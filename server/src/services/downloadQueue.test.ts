import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { QueueJob } from '@videodeck/shared/api';
import type { Mock, MockedFunction, MockInstance } from 'vitest';
import { at, indexEntry, indexFile } from '../test-utils';
import { removePartialDownloads, writeTextAtomic } from '../utils/fsUtils';
import { logger } from '../utils/logger';
import { isSafeVideoStem } from '../utils/videoStem';
import type { EnqueueRequest, SpawnedProcess } from './downloadQueue';
import {
  clearIndexRetries,
  DownloadQueue,
  detectIncompleteJob,
  indexChangedVideos,
  readConcurrency,
  restoreQueueState,
} from './downloadQueue';
import { DEFAULT_DOWNLOAD_OPTIONS } from './folderConfig';
import { loadIndex, refreshIndex } from './folderIndex';
import { adoptOriginalSubtitlesInPlace } from './originalSubtitles';
import { commitStagedRefresh, removeStaging, stagedCommentsInterrupted, sweepStagingDirs } from './refreshStaging';
import { readUnavailable, recordUnavailable } from './unavailableVideos';
import { folderReindexInFlight, indexVideosFromDisk } from './videoScanner';
import { buildFormatSelector, buildYtDlpArgs, escapeOutputTemplate, OUTPUT_TEMPLATE, PROGRESS_TEMPLATE } from './ytdlp';

vi.mock('./folderIndex', async () => ({
  ...(await vi.importActual<typeof import('./folderIndex')>('./folderIndex')),
  refreshIndex: vi.fn(),
}));
// Stubs the scanner: these tests are about the post-job hook, its check that
// flags an incomplete job, and its retries. The scanner's own wait for a
// reindex in flight is tested in videoScanner.test.ts and in
// deepServer.integration.test.ts.
vi.mock('./videoScanner', () => ({
  folderReindexInFlight: vi.fn(),
  indexVideosFromDisk: vi.fn(),
}));
vi.mock('../utils/fsUtils', async () => ({
  ...(await vi.importActual<typeof import('../utils/fsUtils')>('../utils/fsUtils')),
  removePartialDownloads: vi.fn(),
  writeTextAtomic: vi.fn(),
}));
// The file work of a staged run (an update or a comment repair that writes
// into the staging directory) has its own tests (refreshStaging.test.ts), and
// the client journeys run it for real; here it is instant, so the queue's own
// timing is what these tests observe.
vi.mock('./refreshStaging', async () => ({
  ...(await vi.importActual<typeof import('./refreshStaging')>('./refreshStaging')),
  commitStagedRefresh: vi.fn(),
  removeStaging: vi.fn(),
  stagedCommentsInterrupted: vi.fn(),
  sweepStagingDirs: vi.fn(),
}));
// The same goes for the step that turns the original-language captions of a
// download or a sidecar repair into the plain subtitle files: it has its own
// tests (originalSubtitles.test.ts), and the deep server suite runs it for
// real (integration/originalSubtitles.integration.test.ts).
vi.mock('./originalSubtitles', async () => ({
  ...(await vi.importActual<typeof import('./originalSubtitles')>('./originalSubtitles')),
  adoptOriginalSubtitlesInPlace: vi.fn(),
}));

/**
 * The real code behind the spies of the sweep, the atomic write and the
 * subtitle step. `vi.importActual` returns a promise, so the capture of the
 * unmocked modules moves into a hook: the tests that want the real code put it
 * back with `mockImplementation`, and the rest keep a spy that does nothing.
 */
let realFsUtils: typeof import('../utils/fsUtils');
let realOriginalSubtitles: typeof import('./originalSubtitles');
beforeAll(async () => {
  realFsUtils = await vi.importActual<typeof import('../utils/fsUtils')>('../utils/fsUtils');
  realOriginalSubtitles = await vi.importActual<typeof import('./originalSubtitles')>('./originalSubtitles');
});

const mockedRefreshIndex = refreshIndex as MockedFunction<typeof refreshIndex>;
const mockedIndexVideosFromDisk = indexVideosFromDisk as MockedFunction<typeof indexVideosFromDisk>;
const mockedFolderReindexInFlight = folderReindexInFlight as MockedFunction<typeof folderReindexInFlight>;
const mockedRemovePartialDownloads = removePartialDownloads as MockedFunction<typeof removePartialDownloads>;
const mockedWriteTextAtomic = writeTextAtomic as MockedFunction<typeof writeTextAtomic>;
const mockedCommitStagedRefresh = commitStagedRefresh as MockedFunction<typeof commitStagedRefresh>;
const mockedRemoveStaging = removeStaging as MockedFunction<typeof removeStaging>;
const mockedStagedCommentsInterrupted = stagedCommentsInterrupted as MockedFunction<typeof stagedCommentsInterrupted>;
const mockedSweepStagingDirs = sweepStagingDirs as MockedFunction<typeof sweepStagingDirs>;
const mockedAdoptInPlace = adoptOriginalSubtitlesInPlace as MockedFunction<typeof adoptOriginalSubtitlesInPlace>;

beforeEach(() => {
  // Implementations set per test, so a reset between tests cannot leave a
  // mock that answers undefined where the queue awaits a report
  mockedCommitStagedRefresh.mockResolvedValue({ committed: [], notes: [] });
  mockedRemoveStaging.mockResolvedValue(undefined);
  mockedStagedCommentsInterrupted.mockResolvedValue(false);
  mockedSweepStagingDirs.mockResolvedValue(undefined);
  mockedAdoptInPlace.mockResolvedValue([]);
});

class FakeProcess extends EventEmitter implements SpawnedProcess {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid?: number;
  kill = vi.fn((signal?: NodeJS.Signals) => {
    // simulate the OS closing the process shortly after SIGTERM
    setImmediate(() => this.emit('close', signal === 'SIGTERM' ? null : 0));
    return true;
  });

  output(text: string): void {
    this.stdout.emit('data', Buffer.from(text));
  }

  exit(code: number | null): void {
    this.emit('close', code);
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  cwd: string;
  process: FakeProcess;
}

function createFakeSpawn() {
  const calls: SpawnCall[] = [];
  const spawnFn = vi.fn((command: string, args: string[], options: { cwd: string }) => {
    const process = new FakeProcess();
    calls.push({ command, args, cwd: options.cwd, process });
    return process;
  });
  return { calls, spawnFn };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Wait until the file system reaches the expected state (the sweep is async) */
async function waitForFile(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('file system never reached the expected state');
}

const request = (videoId: string, overrides: Partial<EnqueueRequest> = {}): EnqueueRequest => ({
  folderPath: '/videos/channel-a',
  videoId,
  videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
  title: `Video ${videoId}`,
  type: 'download',
  ...overrides,
});

describe('indexChangedVideos', () => {
  const jobWithoutStart: QueueJob = {
    id: 'job-1',
    folderPath: '/videos/channel-a',
    videoId: 'abc',
    videoUrl: 'https://yt/abc',
    type: 'download',
    status: 'running',
    createdAt: '2025-01-01T10:00:00.000Z',
    log: [],
    logLineCount: 0,
  };
  const job: QueueJob = { ...jobWithoutStart, startedAt: '2025-01-01T10:05:00.000Z' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* silence the job-progress info logs */
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refreshes the folder index from the job start and indexes the changed videos in Elasticsearch', async () => {
    mockedRefreshIndex.mockResolvedValue({
      index: {
        ...indexFile([]),
        builtAt: 'x',
        entries: {
          abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }),
          old: indexEntry({ baseName: '20240101_Old', videoFile: '20240101_Old.mp4' }),
        },
      },
      changed: ['abc', 'ghost'],
      removed: [],
    });
    mockedIndexVideosFromDisk.mockResolvedValue(1);

    await indexChangedVideos(job);

    expect(mockedRefreshIndex).toHaveBeenCalledWith(
      '/videos/channel-a',
      new Date('2025-01-01T10:05:00.000Z').getTime(),
      [],
    );
    expect(mockedIndexVideosFromDisk).toHaveBeenCalledWith('/videos/channel-a', ['20250101_New']);
  });

  it('re-reads the stem a repair worked on, whatever its info.json mtime', async () => {
    // A sidecar repair keeps the info.json it finds (--no-overwrites), so a
    // refresh that re-reads only the info.json files modified since the job
    // started would never see the subtitle it fetched
    mockedRefreshIndex.mockResolvedValue({ index: { ...indexFile([]), builtAt: 'x' }, changed: [], removed: [] });
    const repair: QueueJob = { ...job, type: 'repair', baseName: '20250101_Existing' };

    await indexChangedVideos(repair);

    expect(mockedRefreshIndex).toHaveBeenCalledWith(
      '/videos/channel-a',
      new Date('2025-01-01T10:05:00.000Z').getTime(),
      ['20250101_Existing'],
    );
  });

  it('retries changed-video indexing in the background when the batch did not land', async () => {
    vi.useFakeTimers();
    try {
      mockedRefreshIndex.mockResolvedValue({
        index: {
          ...indexFile([]),
          builtAt: 'x',
          entries: { abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }) },
        },
        changed: ['abc'],
        removed: [],
      });
      // indexVideosFromDisk logs its own failures and never rejects, so a
      // batch that did not land comes back as a short count, not as a throw.
      mockedIndexVideosFromDisk.mockResolvedValue(0);

      await expect(indexChangedVideos(job)).resolves.toBeUndefined();

      mockedIndexVideosFromDisk.mockResolvedValue(1);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(mockedIndexVideosFromDisk).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('retries the earlier batch too when a second job in the folder fails to index', async () => {
    // One retry per folder: a newer failure used to replace the pending batch,
    // and the videos of the first one never reached search
    vi.useFakeTimers();
    try {
      const entry = (baseName: string) => indexEntry({ baseName, videoFile: `${baseName}.mp4` });
      mockedIndexVideosFromDisk.mockResolvedValue(0);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { a: entry('20250101_A') } },
        changed: ['a'],
        removed: [],
      });
      await indexChangedVideos(job);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { b: entry('20250101_B') } },
        changed: ['b'],
        removed: [],
      });
      await indexChangedVideos({ ...job, id: 'job-2', videoId: 'b' });

      mockedIndexVideosFromDisk.mockResolvedValue(2);
      await vi.advanceTimersByTimeAsync(30_000);

      const retried = mockedIndexVideosFromDisk.mock.calls.at(-1)?.[1] ?? [];
      expect([...retried].sort()).toEqual(['20250101_A', '20250101_B']);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('restarts the backoff for a fresh failure that joins a batch at its last retry', async () => {
    // Batch A failed twice and waits for its last retry. Batch B then fails:
    // the merged retry runs 30 s later with both, and B is not given up on
    // after a single attempt because A was nearly out of them
    vi.useFakeTimers();
    try {
      const entry = (baseName: string) => indexEntry({ baseName, videoFile: `${baseName}.mp4` });
      mockedIndexVideosFromDisk.mockResolvedValue(0);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { a: entry('20250101_A') } },
        changed: ['a'],
        removed: [],
      });
      await indexChangedVideos(job);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(120_000);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { b: entry('20250101_B') } },
        changed: ['b'],
        removed: [],
      });
      await indexChangedVideos({ ...job, id: 'job-2', videoId: 'b' });
      const callsBefore = mockedIndexVideosFromDisk.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);

      expect(mockedIndexVideosFromDisk.mock.calls.length).toBe(callsBefore + 1);
      const retried = mockedIndexVideosFromDisk.mock.calls.at(-1)?.[1] ?? [];
      expect([...retried].sort()).toEqual(['20250101_A', '20250101_B']);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('keeps the retries of a fresh batch when a retry at its last attempt fails into it', async () => {
    // Batch A is on its last retry when batch B fails. A's retry then fails
    // too while B waits for its first one: the merged batch keeps B's count,
    // so A running out of attempts cannot take B down with it
    vi.useFakeTimers();
    try {
      const entry = (baseName: string) => indexEntry({ baseName, videoFile: `${baseName}.mp4` });
      mockedIndexVideosFromDisk.mockResolvedValue(0);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { a: entry('20250101_A') } },
        changed: ['a'],
        removed: [],
      });
      await indexChangedVideos(job);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(120_000);
      let finishLastRetry: (indexed: number) => void = () => undefined;
      mockedIndexVideosFromDisk.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            finishLastRetry = resolve;
          }),
      );
      await vi.advanceTimersByTimeAsync(480_000);
      mockedRefreshIndex.mockResolvedValueOnce({
        index: { ...indexFile([]), builtAt: 'x', entries: { b: entry('20250101_B') } },
        changed: ['b'],
        removed: [],
      });
      await indexChangedVideos({ ...job, id: 'job-2', videoId: 'b' });
      finishLastRetry(0);
      const callsBefore = mockedIndexVideosFromDisk.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);

      expect(mockedIndexVideosFromDisk.mock.calls.length).toBe(callsBefore + 1);
      const retried = mockedIndexVideosFromDisk.mock.calls.at(-1)?.[1] ?? [];
      expect([...retried].sort()).toEqual(['20250101_A', '20250101_B']);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  const changedNewVideo = () =>
    mockedRefreshIndex.mockResolvedValue({
      index: {
        ...indexFile([]),
        builtAt: 'x',
        entries: { abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }) },
      },
      changed: ['abc'],
      removed: [],
    });

  it('hands the changed videos to a reindex of the folder in flight without holding the job', async () => {
    // The job is done once the hook returns, and a running download holds its
    // folder: the videos wait for the reindex, the job does not
    let finishReindex: () => void = () => undefined;
    mockedFolderReindexInFlight.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishReindex = () => resolve();
      }),
    );
    changedNewVideo();
    mockedIndexVideosFromDisk.mockResolvedValue(1);

    let returned = false;
    const hook = indexChangedVideos(job).then(() => {
      returned = true;
    });
    try {
      await vi.waitFor(() => expect(returned, 'the hook returns while the reindex still runs').toBe(true));
      expect(mockedFolderReindexInFlight).toHaveBeenCalledWith(job.folderPath);
      expect(mockedIndexVideosFromDisk).not.toHaveBeenCalled();
    } finally {
      finishReindex();
      await hook;
    }

    await vi.waitFor(() => expect(mockedIndexVideosFromDisk).toHaveBeenCalledWith(job.folderPath, ['20250101_New']));
  });

  it('retries a batch that waited for a reindex when it comes up short', async () => {
    vi.useFakeTimers();
    try {
      mockedFolderReindexInFlight.mockReturnValueOnce(Promise.resolve());
      changedNewVideo();
      mockedIndexVideosFromDisk.mockResolvedValue(0);

      await indexChangedVideos(job);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockedIndexVideosFromDisk).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockedIndexVideosFromDisk).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('logs a warning instead of letting a rejected index retry escape', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
        /* the retry warning is the assertion */
      });
      mockedRefreshIndex.mockResolvedValue({
        index: {
          ...indexFile([]),
          builtAt: 'x',
          entries: { abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }) },
        },
        changed: ['abc'],
        removed: [],
      });
      mockedIndexVideosFromDisk.mockResolvedValue(0); // schedules the background retry
      await indexChangedVideos(job);

      // The retry path is one refactor away from rejecting (today the scanner
      // swallows its own failures), and a bare `void promise.then(…)` would
      // turn that into an unhandled rejection.
      mockedIndexVideosFromDisk.mockRejectedValue(new Error('Elasticsearch is down'));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Retry indexing 1 videos in /videos/channel-a failed: Elasticsearch is down'),
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('does not schedule a retry when every changed video was indexed', async () => {
    vi.useFakeTimers();
    try {
      mockedRefreshIndex.mockResolvedValue({
        index: {
          ...indexFile([]),
          builtAt: 'x',
          entries: { abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }) },
        },
        changed: ['abc'],
        removed: [],
      });
      mockedIndexVideosFromDisk.mockResolvedValue(1);

      await indexChangedVideos(job);
      await vi.advanceTimersByTimeAsync(600_000);

      expect(mockedIndexVideosFromDisk).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      clearIndexRetries();
    }
  });

  it('leaves a download alone when its media landed in a folder that already had an index', async () => {
    // The enqueue route builds the folder index before the job runs, so the
    // index on disk never lists the video the job is downloading; the check
    // that flags a missing download has to read the index that the folder
    // index refresh after the job returns
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-verify-indexed-'));
    try {
      await loadIndex(dir);
      await fs.writeFile(path.join(dir, '20250101_New.mp4'), 'video', 'utf-8');
      await fs.writeFile(path.join(dir, '20250101_New.info.json'), JSON.stringify({ id: 'abc' }), 'utf-8');
      mockedRefreshIndex.mockResolvedValue({
        index: {
          ...indexFile([]),
          entries: { abc: indexEntry({ baseName: '20250101_New', videoFile: '20250101_New.mp4' }) },
        },
        changed: [],
        removed: [],
      });
      const download: QueueJob = { ...job, folderPath: dir, type: 'download', status: 'running' };

      await indexChangedVideos(download);

      expect(download.incomplete).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks a repair incomplete when its stem has no media on disk', () => {
    // The disk is the witness: sidecars with no video file beside them mean
    // the media is missing, whatever the exit code said
    const repair: QueueJob = { ...jobWithoutStart, baseName: 'Video', type: 'repair', status: 'running' };

    const reason = detectIncompleteJob(repair, indexFile([]), new Set(['Video.info.json', 'Video.en.vtt']));

    expect(reason).toMatch(/incomplete: Video has no video file, only 2 sidecar/);
  });

  it('leaves a download job alone when the folder holds no files at all', () => {
    // An unmounted drive and a folder that lost everything read the same way,
    // and blaming the job for an unplugged disk would be wrong twice.
    const download: QueueJob = { ...jobWithoutStart, type: 'download', status: 'running' };

    expect(detectIncompleteJob(download, indexFile([]), new Set())).toBeNull();
  });

  it('never flags an update job, which rewrites the sidecars of a video that is there', () => {
    const update: QueueJob = { ...jobWithoutStart, type: 'update', baseName: '20240101_Kept', status: 'running' };

    expect(detectIncompleteJob(update, indexFile([]), new Set(['Other.info.json']))).toBeNull();
  });

  it('reports a download the refreshed index does not list', () => {
    // The refresh adds a video only once its media file is there
    const download: QueueJob = { ...jobWithoutStart, type: 'download', status: 'running' };

    expect(detectIncompleteJob(download, indexFile([]), new Set(['Other.info.json']))).toMatch(
      /incomplete: abc has no video file on disk/,
    );
  });

  it('keeps a job green when the folder cannot be listed', async () => {
    // A folder that cannot be read must not turn a finished job into a failed
    // one: the next poll simply shows no verdict.
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {
      /* the warning is not the assertion */
    });
    mockedRefreshIndex.mockResolvedValue({ index: indexFile([]), changed: [], removed: [] });

    const job: QueueJob = { ...jobWithoutStart, folderPath: '/definitely/not/here', status: 'running' };
    await indexChangedVideos(job);

    expect(job.incomplete).toBeUndefined();
    warn.mockRestore();
  });

  it('falls back to createdAt and skips Elasticsearch when nothing changed', async () => {
    mockedRefreshIndex.mockResolvedValue({
      index: { ...indexFile([]), builtAt: 'x' },
      changed: [],
      removed: [],
    });

    await indexChangedVideos(jobWithoutStart);

    expect(mockedRefreshIndex).toHaveBeenCalledWith(
      '/videos/channel-a',
      new Date('2025-01-01T10:00:00.000Z').getTime(),
      [],
    );
    expect(mockedIndexVideosFromDisk).not.toHaveBeenCalled();
  });
});

describe('buildYtDlpArgs', () => {
  it('leaves 179 characters for the title under the stem cap', () => {
    // The names are ASCII (--restrict-filenames), so the app's own stem cap is
    // the limit: a longer stem is dropped by the index and refused at spawn
    const stem = (titleLength: number) =>
      OUTPUT_TEMPLATE.replace('%(upload_date)s', '20260101')
        .replace('%(title)s', 'a'.repeat(titleLength))
        .replace('%(id)s', '-abc_def_gh')
        .replace('.%(ext)s', '');

    expect(isSafeVideoStem(stem(179))).toBe(true);
    expect(isSafeVideoStem(stem(180))).toBe(false);
  });

  it('builds a full download with the archive file and restricted names', () => {
    const args = buildYtDlpArgs({ type: 'download', videoUrl: 'https://yt/x' });

    expect(args).toContain('--download-archive');
    expect(args[args.indexOf('--download-archive') + 1]).toBe('archive.txt');
    expect(args).toContain('--restrict-filenames');
    // The id ends the name: two videos of one day whose titles sanitize alike
    // shared a stem, and the second rewrote the first one's metadata
    expect(args[args.indexOf('-o') + 1]).toBe('%(upload_date)s_%(title)s_%(id)s.%(ext)s');
    // Trimming cuts a name from its end, the id first
    expect(args).not.toContain('--trim-filenames');
    expect(args).toContain('--no-playlist');
    expect(args).toContain('--write-info-json');
    expect(args).toContain('--write-comments');
    expect(args).not.toContain('--skip-download');
    expect(args.at(-1)).toBe('https://yt/x');
  });

  it('builds a metadata-only update pinned to the existing file stem', () => {
    const args = buildYtDlpArgs({
      id: 'job-1',
      type: 'update',
      videoUrl: 'https://yt/x',
      baseName: '20240101_Old_Title',
    });

    expect(args).toContain('--skip-download');
    expect(args).toContain('--no-playlist');
    // Into the job's staging directory: the update's output is merged into
    // the archived files afterwards, never written over them
    expect(args[args.indexOf('-o') + 1]).toBe('.videodeck-staging/job-1/20240101_Old_Title.%(ext)s');
    expect(args).not.toContain('--download-archive');
    expect(args).not.toContain('--restrict-filenames');
    expect(args).toContain('--write-info-json');
    expect(args).toContain('--write-thumbnail');
    expect(args).toContain('--write-subs');
  });

  it('escapes percent signs in a literal stem', () => {
    expect(escapeOutputTemplate('100%_done')).toBe('100%%_done');
    const args = buildYtDlpArgs({ id: 'job-1', type: 'update', videoUrl: 'u', baseName: '50%_off' });
    expect(args[args.indexOf('-o') + 1]).toBe('.videodeck-staging/job-1/50%%_off.%(ext)s');
  });

  it('rejects an update job without a baseName', () => {
    expect(() => buildYtDlpArgs({ type: 'update', videoUrl: 'u' })).toThrow(/baseName/);
  });

  it('uses default options (2160p, en subtitles, comments) when none are given', () => {
    const args = buildYtDlpArgs({ type: 'download', videoUrl: 'u' });

    expect(args[args.indexOf('-f') + 1]).toBe(buildFormatSelector(2160));
    expect(args[args.indexOf('--sub-lang') + 1]).toBe('en,en-orig');
    expect(args).toContain('--write-comments');
  });

  it('applies per-folder options: height cap, subtitle languages, no comments', () => {
    const options = { maxHeight: 1080, subLangs: ['pl', 'en'], writeComments: false };
    const args = buildYtDlpArgs({ type: 'download', videoUrl: 'u', options });

    const format = args[args.indexOf('-f') + 1];
    expect(format).toBe(
      'bestvideo[height<=1080][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]',
    );
    expect(format).not.toContain('2160');
    expect(format).toContain('[vcodec^=avc1]');
    expect(args[args.indexOf('--sub-lang') + 1]).toBe('pl,pl-orig,en,en-orig');
    expect(args).toContain('--write-subs');
    expect(args).not.toContain('--write-comments');
  });

  it('prefers h264/avc1 mp4 before falling back to other codecs', () => {
    const selector = buildFormatSelector(2160);

    const [preferred, mp4, anyVideo] = selector.split('/');
    expect(preferred).toBe('bestvideo[height<=2160][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]');
    expect(mp4).toBe('bestvideo[height<=2160][ext=mp4]+bestaudio[ext=m4a]');
    expect(anyVideo).toBe('bestvideo[height<=2160]+bestaudio');
  });

  it('skips all subtitle flags when subLangs is empty', () => {
    const options = { maxHeight: 2160, subLangs: [], writeComments: true };
    const args = buildYtDlpArgs({ type: 'download', videoUrl: 'u', options });

    expect(args).not.toContain('--sub-lang');
    expect(args).not.toContain('--write-subs');
    expect(args).not.toContain('--write-auto-subs');
    expect(args).toContain('--write-info-json');
    expect(args).toContain('--write-thumbnail');
  });

  it('applies subtitle and comment options to update jobs too', () => {
    const options = { maxHeight: 720, subLangs: ['pl'], writeComments: false };
    const args = buildYtDlpArgs({ id: 'job-1', type: 'update', videoUrl: 'u', baseName: 'x', options });

    expect(args[args.indexOf('--sub-lang') + 1]).toBe('pl,pl-orig');
    expect(args).not.toContain('--write-comments');
    expect(args).not.toContain('-f'); // no video → no format selector
  });

  it('appends per-folder extraArgs right before the URL', () => {
    const options = {
      maxHeight: 2160,
      subLangs: ['en'],
      writeComments: true,
      extraArgs: ['--no-warnings'],
    };

    const download = buildYtDlpArgs({ type: 'download', videoUrl: 'https://yt/x', options });
    expect(download.slice(-2)).toEqual(['--no-warnings', 'https://yt/x']);

    const update = buildYtDlpArgs({
      id: 'job-1',
      type: 'update',
      videoUrl: 'https://yt/x',
      baseName: 'stem',
      options,
    });
    expect(update.slice(-2)).toEqual(['--no-warnings', 'https://yt/x']);
  });

  it('adds file-access retries and the progress template to both job types', () => {
    const download = buildYtDlpArgs({ type: 'download', videoUrl: 'u' });
    const update = buildYtDlpArgs({ id: 'job-1', type: 'update', videoUrl: 'u', baseName: 'x' });

    for (const args of [download, update]) {
      expect(args[args.indexOf('--file-access-retries') + 1]).toBe('10');
      expect(args[args.indexOf('--retry-sleep') + 1]).toBe('file_access:exp=1:10');
      expect(args[args.indexOf('--progress-delta') + 1]).toBe('1');
      expect(args[args.indexOf('--progress-template') + 1]).toBe(PROGRESS_TEMPLATE);
    }
  });

  it('adds impersonation, fragment concurrency and SponsorBlock when configured', () => {
    const options = {
      maxHeight: 2160,
      subLangs: ['en'],
      writeComments: true,
      impersonate: true,
      concurrentFragments: 4,
      sponsorblockRemove: true,
    };
    const args = buildYtDlpArgs({ type: 'download', videoUrl: 'u', options });

    expect(args[args.indexOf('--impersonate') + 1]).toBe('chrome');
    expect(args[args.indexOf('-N') + 1]).toBe('4');
    expect(args[args.indexOf('--sponsorblock-remove') + 1]).toBe('sponsor,selfpromo,interaction');

    // defaults keep the old behaviour
    const defaults = buildYtDlpArgs({ type: 'download', videoUrl: 'u' });
    expect(defaults).not.toContain('--impersonate');
    expect(defaults).not.toContain('-N');
    expect(defaults).not.toContain('--sponsorblock-remove');
  });
});

describe('DownloadQueue', () => {
  let spawn: ReturnType<typeof createFakeSpawn>;
  let afterJob: Mock<(job: QueueJob) => Promise<void>>;
  let queue: DownloadQueue;
  let consoleErrorSpy: MockInstance;

  /** n-th spawned yt-dlp process (fails the test when there is none) */
  const spawned = (index = 0): SpawnCall => at(spawn.calls, index);

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      /* silence expected error logs */
    });
    mockedRemovePartialDownloads.mockClear();
    spawn = createFakeSpawn();
    afterJob = vi.fn().mockResolvedValue(undefined);
    queue = new DownloadQueue({
      maxConcurrent: 2,
      maxConcurrentUpdates: 3,
      logTail: 5,
      maxAttempts: 1,
      spawnFn: spawn.spawnFn,
      afterJob,
    });
  });

  const update = (videoId: string, overrides: Partial<EnqueueRequest> = {}): EnqueueRequest =>
    request(videoId, { type: 'update', baseName: `20240101_${videoId}`, ...overrides });

  const statuses = () => queue.list().map((job) => [job.videoId, job.status]);

  afterEach(async () => {
    // A killed FakeProcess closes on the next setImmediate, and the queue then
    // sweeps the partial files of its job. A test that cancels a running job
    // and returns at once would leave that sweep to the test after it, which
    // may assert that nothing was swept.
    await flush();
    vi.restoreAllMocks();
  });

  it('starts a job immediately with yt-dlp in the folder as cwd', () => {
    const job = at(queue.enqueue([request('a')]), 0);

    expect(job.status).toBe('running');
    expect(spawn.calls).toHaveLength(1);
    expect(spawned().command).toBe('yt-dlp');
    expect(spawned().cwd).toBe('/videos/channel-a');
    expect(spawned().args).toContain('https://www.youtube.com/watch?v=a');
  });

  it('leaves optional fields absent on the job when the request has none', () => {
    const job = at(
      queue.enqueue([
        {
          folderPath: '/videos/channel-a',
          videoId: 'a',
          videoUrl: 'https://yt/a',
          type: 'download',
        },
      ]),
      0,
    );

    expect('title' in job).toBe(false);
    expect('baseName' in job).toBe(false);
    expect('options' in job).toBe(false);
  });

  it('passes per-folder options through to the spawned command', () => {
    queue.enqueue([request('a', { options: { maxHeight: 1080, subLangs: ['pl'], writeComments: false } })]);

    const args = spawned().args;
    expect(args[args.indexOf('-f') + 1]).toContain('height<=1080');
    expect(args[args.indexOf('--sub-lang') + 1]).toBe('pl,pl-orig');
    expect(args).not.toContain('--write-comments');
  });

  it('passes baseName through to update jobs', () => {
    queue.enqueue([request('a', { type: 'update', baseName: '20240101_A' })]);

    expect(spawned().args).toContain('--skip-download');
    expect(spawned().args).toContainEqual(
      expect.stringMatching(/^\.videodeck-staging\/[\w-]+\/20240101_A\.%\(ext\)s$/),
    );
  });

  it('runs at most one download per folder and respects the download limit', () => {
    queue.enqueue([
      request('a'),
      request('b'),
      request('c', { folderPath: '/videos/channel-b' }),
      request('d', { folderPath: '/videos/channel-c' }),
    ]);

    expect(statuses()).toEqual([
      ['a', 'running'],
      ['b', 'queued'], // same folder as a
      ['c', 'running'],
      ['d', 'queued'], // download limit of 2 reached
    ]);
  });

  describe('updates run in parallel', () => {
    it('runs several updates of one folder at once, up to the update limit', () => {
      queue.enqueue([update('a'), update('b'), update('c'), update('d')]);

      expect(statuses()).toEqual([
        ['a', 'running'],
        ['b', 'running'],
        ['c', 'running'],
        ['d', 'queued'], // update limit of 3 reached
      ]);
      expect(spawn.calls.map((call) => call.cwd)).toEqual(Array(3).fill('/videos/channel-a'));
      for (const call of spawn.calls) {
        expect(call.args).toContain('--skip-download');
      }
    });

    it('counts updates and downloads against separate limits', () => {
      queue.enqueue([
        request('d1', { folderPath: '/videos/channel-b' }),
        request('d2', { folderPath: '/videos/channel-c' }),
        request('d3', { folderPath: '/videos/channel-d' }),
        update('u1'),
        update('u2'),
        update('u3'),
        update('u4'),
      ]);

      expect(statuses()).toEqual([
        ['d1', 'running'],
        ['d2', 'running'],
        ['d3', 'queued'], // download limit, untouched by the updates
        ['u1', 'running'],
        ['u2', 'running'],
        ['u3', 'running'],
        ['u4', 'queued'], // update limit, untouched by the downloads
      ]);
    });

    it('lets a download and updates share a folder, but never two downloads', () => {
      queue.enqueue([update('u1'), update('u2'), request('d1'), request('d2')]);

      expect(statuses()).toEqual([
        ['u1', 'running'],
        ['u2', 'running'],
        ['d1', 'running'], // updates do not hold the folder for downloads
        ['d2', 'queued'], // d1 does: archive.txt
      ]);
    });

    it('does not let a queued download in a busy folder hold up updates behind it', () => {
      queue.enqueue([request('d1'), request('d2'), update('u1')]);

      expect(statuses()).toEqual([
        ['d1', 'running'],
        ['d2', 'queued'],
        ['u1', 'running'],
      ]);
    });

    it('starts the next update as soon as one finishes', async () => {
      queue.enqueue([update('a'), update('b'), update('c'), update('d')]);
      expect(spawn.calls).toHaveLength(3);

      spawned(1).process.exit(0);
      await flush();
      await flush();

      expect(statuses()).toEqual([
        ['a', 'running'],
        ['b', 'done'],
        ['c', 'running'],
        ['d', 'running'],
      ]);
      expect(spawned(3).args).toContain('https://www.youtube.com/watch?v=d');
    });

    it('runs two updates at once by default', () => {
      queue = new DownloadQueue({ spawnFn: spawn.spawnFn, afterJob });
      queue.enqueue([update('a'), update('b'), update('c')]);

      expect(statuses()).toEqual([
        ['a', 'running'],
        ['b', 'running'],
        ['c', 'queued'],
      ]);
    });

    it('treats the update limit as at least one', () => {
      queue = new DownloadQueue({ maxConcurrentUpdates: 0, spawnFn: spawn.spawnFn, afterJob });
      queue.enqueue([update('a'), update('b')]);

      expect(statuses()).toEqual([
        ['a', 'running'],
        ['b', 'queued'],
      ]);
    });
  });

  it("finishes a download yt-dlp only warned about, whatever its title or yt-dlp's notices say", async () => {
    // yt-dlp prints an age notice for a video it can still download through
    // another client, and a title reaches the log through the Destination
    // line: an exit-0 run carrying either used to fail as 'age-gate', with
    // the video recorded as unavailable for 30 days
    const [job] = queue.enqueue([request('aaaaaaaaaaa')]);
    spawned().process.output('[download] Destination: 20240101_Why_my_video_got_age-restricted.f137.mp4\n');
    spawned().process.output('[youtube] aaaaaaaaaaa: This video is age-restricted; some formats may be missing\n');

    spawned().process.exit(0);
    await flush();

    expect(queue.get(job?.id ?? '')?.status).toBe('done');
    expect(afterJob).toHaveBeenCalledTimes(1);
  });

  it('logs every job that ends in an error, with its reason', async () => {
    // The finished list keeps a job for an hour and a restart drops it; the
    // server log is where an overnight batch's failures can still be read
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const [job] = queue.enqueue([request('aaaaaaaaaaa')]);
    spawned().process.output('ERROR: [youtube] aaaaaaaaaaa: Private video. Sign in if you have been granted access\n');

    spawned().process.exit(1);
    await flush();

    expect(queue.get(job?.id ?? '')?.status).toBe('error');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`Job ${job?.id} .*failed.*private`)));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ERROR: [youtube] aaaaaaaaaaa: Private video'));
  });

  it('kills every tracked process group at once, synchronously, never a group below 2', () => {
    // An 'exit' listener cannot await: the kill has to be a plain call
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      queue.enqueue([request('a'), request('b', { folderPath: '/videos/channel-b' })]);
      spawned(0).process.pid = 4242;
      spawned(1).process.pid = 1;

      queue.killAllProcessesNow();

      expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
      expect(kill).not.toHaveBeenCalledWith(-1, expect.anything());
    } finally {
      kill.mockRestore();
    }
  });

  describe('staged metadata runs', () => {
    /** The one job of a fresh enqueue */
    const only = (requests: EnqueueRequest[]): QueueJob => at(queue.enqueue(requests), 0);

    it('commits a staged update before its post-job hook, then finishes it', async () => {
      mockedCommitStagedRefresh.mockResolvedValue({ committed: [], notes: ['kept 3 archived comments'] });
      const job = only([update('a')]);

      spawned().process.exit(0);
      await flush();

      expect(mockedCommitStagedRefresh).toHaveBeenCalledWith({
        folderPath: '/videos/channel-a',
        jobId: job.id,
        stem: '20240101_a',
        videoId: 'a',
        requestsHumanSubtitles: true,
        subLangs: ['en'],
      });
      expect(mockedCommitStagedRefresh.mock.invocationCallOrder[0]).toBeLessThan(
        afterJob.mock.invocationCallOrder[0] ?? 0,
      );
      expect(queue.get(job.id)?.status).toBe('done');
      expect(queue.get(job.id)?.log).toContain('kept 3 archived comments');
    });

    it('stages a comment repair, and leaves a sidecar repair and a download alone', async () => {
      queue.enqueue([
        request('c', { type: 'repair', baseName: '20240101_c', writeComments: true }),
        request('s', { type: 'repair', baseName: '20240101_s', folderPath: '/videos/channel-b' }),
        request('d', { folderPath: '/videos/channel-c' }),
      ]);
      for (const call of spawn.calls) {
        call.process.exit(0);
      }
      await flush();

      expect(mockedCommitStagedRefresh.mock.calls.map(([options]) => options.stem)).toEqual(['20240101_c']);
    });

    it('merges nothing for an update cancelled while it waited for its post-job hook', async () => {
      // Post-job hooks run one at a time per folder. The first job's hook is
      // held, so the second job waits for its own hook with no process left,
      // and a cancel then has to keep its staged files out of the channel folder
      let releaseFirst = (): void => undefined;
      afterJob.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFirst = resolve;
          }),
      );
      const [, second] = queue.enqueue([update('a'), update('b')]);
      spawned(0).process.exit(0);
      await flush();
      spawned(1).process.exit(0);
      await flush();

      queue.cancel(second?.id ?? '');
      releaseFirst();
      await flush();
      await flush();

      expect(mockedCommitStagedRefresh.mock.calls.map(([options]) => options.stem)).toEqual(['20240101_a']);
      expect(mockedRemoveStaging).toHaveBeenCalledWith('/videos/channel-a', second?.id, expect.any(Set));
      expect(queue.get(second?.id ?? '')?.status).toBe('cancelled');
    });

    it('discards a failed staged run before it retries, and never commits it', async () => {
      queue = new DownloadQueue({ maxAttempts: 2, retryDelayMs: 1, spawnFn: spawn.spawnFn, afterJob });
      const job = only([update('a')]);

      spawned().process.exit(1);
      await flush();

      expect(mockedRemoveStaging).toHaveBeenCalledWith('/videos/channel-a', job.id, expect.any(Set));
      expect(mockedCommitStagedRefresh).not.toHaveBeenCalled();
      expect(queue.get(job.id)?.status).toBe('running');
    });

    it('keeps the staging of the other live jobs when one discards its own', async () => {
      // removeStaging gets the ids of the live jobs, which is what keeps the
      // staging directory of a concurrent staged run
      const [first, second] = queue.enqueue([update('a'), update('b')]);

      spawned(0).process.exit(1);
      await flush();

      const [, jobId, active] = mockedRemoveStaging.mock.calls.at(-1) ?? [];
      expect(jobId).toBe(first?.id);
      expect(active?.has(second?.id ?? '')).toBe(true);
    });

    it('discards the staging of a staged run cancelled while it ran, once its process is gone', async () => {
      const job = only([update('a')]);

      queue.cancel(job.id);
      expect(mockedRemoveStaging).not.toHaveBeenCalled();
      await flush();

      expect(mockedRemoveStaging).toHaveBeenCalledWith('/videos/channel-a', job.id, expect.any(Set));
      expect(mockedCommitStagedRefresh).not.toHaveBeenCalled();
    });

    it('discards a staged run the watchdog killed before it retries', async () => {
      vi.useFakeTimers();
      try {
        queue = new DownloadQueue({ idleTimeoutMs: 1000, maxAttempts: 2, spawnFn: spawn.spawnFn, afterJob });
        const job = only([update('a')]);

        await vi.advanceTimersByTimeAsync(1250);
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(0);

        expect(mockedRemoveStaging).toHaveBeenCalledWith('/videos/channel-a', job.id, expect.any(Set));
        expect(mockedCommitStagedRefresh).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('tells the commit when the folder turned human subtitle tracks off', async () => {
      // --no-write-subs makes yt-dlp write machine captions under the name of
      // a human track the archived files hold
      const options = { ...DEFAULT_DOWNLOAD_OPTIONS, extraArgs: ['--no-write-subs'] };
      only([update('a', { options })]);

      spawned().process.exit(0);
      await flush();

      expect(mockedCommitStagedRefresh).toHaveBeenCalledWith(
        expect.objectContaining({ requestsHumanSubtitles: false }),
      );
    });

    it('merges a comment refresh YouTube cut short, without a retry', async () => {
      queue = new DownloadQueue({ maxAttempts: 3, retryDelayMs: 1, spawnFn: spawn.spawnFn, afterJob });
      mockedStagedCommentsInterrupted.mockResolvedValue(true);
      const job = only([request('a', { type: 'repair', baseName: '20240101_a', writeComments: true })]);

      spawned().process.exit(1);
      await flush();
      await flush();

      expect(mockedCommitStagedRefresh).toHaveBeenCalledTimes(1);
      expect(queue.get(job.id)?.status).toBe('done');
      expect(spawn.calls).toHaveLength(1);
    });

    it('fails the job when its staged files cannot be committed, and still runs the hook', async () => {
      mockedCommitStagedRefresh.mockRejectedValue(new Error('ENOSPC: no space left on device'));
      const job = only([update('a')]);

      spawned().process.exit(0);
      await flush();
      await flush();

      expect(queue.get(job.id)?.status).toBe('error');
      expect(queue.get(job.id)?.error).toMatch(/could not apply the refreshed files: .*ENOSPC/);
      expect(afterJob).toHaveBeenCalledTimes(1);
    });
  });

  describe('original-language captions of a run', () => {
    /** The one job of a fresh enqueue */
    const only = (requests: EnqueueRequest[]): QueueJob => at(queue.enqueue(requests), 0);

    it('turns them into the plain files of a download before its post-job hook', async () => {
      only([request('a')]);

      spawned().process.exit(0);
      await flush();

      expect(mockedAdoptInPlace).toHaveBeenCalledWith({
        type: 'download',
        folderPath: '/videos/channel-a',
        videoId: 'a',
        baseName: undefined,
        subLangs: ['en'],
        requestsHumanSubtitles: true,
        writtenFiles: [],
      });
      expect(mockedAdoptInPlace.mock.invocationCallOrder[0]).toBeLessThan(afterJob.mock.invocationCallOrder[0] ?? 0);
    });

    it("hands a sidecar repair its stem and the folder's subtitle options", async () => {
      const options = { ...DEFAULT_DOWNLOAD_OPTIONS, subLangs: ['pl'], extraArgs: ['--no-write-subs'] };
      only([request('s', { type: 'repair', baseName: '20240101_s', options })]);
      // The files the run wrote, as yt-dlp announces them: the step removes
      // only an `-orig` file this run wrote, never an archived one
      spawned().process.output('[download] Destination: ./20240101_s.pl-orig.vtt\n');

      spawned().process.exit(0);
      await flush();

      expect(mockedAdoptInPlace).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'repair',
          baseName: '20240101_s',
          subLangs: ['pl'],
          requestsHumanSubtitles: false,
          writtenFiles: ['20240101_s.pl-orig.vtt'],
        }),
      );
    });

    it('puts what the step reports in the job log', async () => {
      mockedAdoptInPlace.mockResolvedValue(['no en subtitles could be fetched this run']);
      const job = only([request('a')]);

      spawned().process.exit(0);
      await flush();

      expect(queue.get(job.id)?.log).toContain('no en subtitles could be fetched this run');
    });

    it('logs a failed step as a warning, and the job still runs its hook and finishes', async () => {
      mockedAdoptInPlace.mockRejectedValue(new Error('EACCES: permission denied, scandir'));
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const job = only([request('a')]);

      spawned().process.exit(0);
      await flush();

      expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`job ${job.id}.*EACCES`)));
      expect(afterJob).toHaveBeenCalledTimes(1);
      expect(queue.get(job.id)?.status).toBe('done');
    });

    it('leaves a staged run to its merge, which gets the subtitle languages', async () => {
      const options = { ...DEFAULT_DOWNLOAD_OPTIONS, subLangs: ['pl', 'en'] };
      only([update('a', { options })]);

      spawned().process.exit(0);
      await flush();

      expect(mockedAdoptInPlace).not.toHaveBeenCalled();
      expect(mockedCommitStagedRefresh).toHaveBeenCalledWith(expect.objectContaining({ subLangs: ['pl', 'en'] }));
    });

    it('keeps a human track a download brought, with the real step on a seeded folder', async () => {
      mockedAdoptInPlace.mockImplementation(realOriginalSubtitles.adoptOriginalSubtitlesInPlace);
      const folderPath = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-original-subtitles-'));
      try {
        const job = only([request('humantrack1', { folderPath })]);
        // What yt-dlp leaves for a video with an English track written by a
        // person: the info.json lists it under subtitles
        const stemPath = `${folderPath}/20260101_A_talk_humantrack1`;
        await fs.writeFile(
          `${stemPath}.info.json`,
          JSON.stringify({ id: 'humantrack1', subtitles: { en: [{ ext: 'vtt' }] } }),
        );
        await fs.writeFile(`${stemPath}.en.vtt`, 'WEBVTT\n\nwritten by a person\n');
        await fs.writeFile(`${stemPath}.en-orig.vtt`, 'WEBVTT\n\nmachine captions\n');

        spawned().process.exit(0);
        await vi.waitFor(() => expect(queue.get(job.id)?.status).toBe('done'));

        expect(await fs.readFile(`${stemPath}.en.vtt`, 'utf-8')).toBe('WEBVTT\n\nwritten by a person\n');
        expect(existsSync(`${stemPath}.en-orig.vtt`)).toBe(false);
      } finally {
        await fs.rm(folderPath, { recursive: true, force: true });
      }
    });
  });

  describe('post-job hooks per folder', () => {
    /** afterJob that only completes when the test says so */
    const gate = () => {
      const release = new Map<string, () => void>();
      afterJob.mockImplementation(
        (job) =>
          new Promise<void>((resolve) => {
            release.set(job.videoId, resolve);
          }),
      );
      return async (videoId: string) => {
        release.get(videoId)?.();
        await flush();
        await flush();
      };
    };

    it('runs one hook at a time per folder, in the order the jobs finished', async () => {
      const release = gate();
      queue.enqueue([update('a'), update('b'), update('c')]);

      spawned(1).process.exit(0);
      spawned(0).process.exit(0);
      spawned(2).process.exit(0);
      await flush();

      // all three processes are gone, but only the first finisher's hook runs
      expect(afterJob).toHaveBeenCalledTimes(1);
      expect(afterJob).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'b' }));
      expect(statuses().map(([, status]) => status)).toEqual(['running', 'running', 'running']);

      await release('b');
      expect(afterJob).toHaveBeenCalledTimes(2);
      expect(afterJob).toHaveBeenLastCalledWith(expect.objectContaining({ videoId: 'a' }));
      expect(statuses()).toEqual([
        ['a', 'running'],
        ['b', 'done'],
        ['c', 'running'],
      ]);

      await release('a');
      expect(afterJob).toHaveBeenCalledTimes(3);
      expect(afterJob).toHaveBeenLastCalledWith(expect.objectContaining({ videoId: 'c' }));

      await release('c');
      expect(statuses().map(([, status]) => status)).toEqual(['done', 'done', 'done']);
    });

    it('does not make one folder wait for the hooks of another', async () => {
      const release = gate();
      queue.enqueue([update('a'), update('b', { folderPath: '/videos/channel-b' })]);

      spawned(0).process.exit(0);
      spawned(1).process.exit(0);
      await flush();

      expect(afterJob).toHaveBeenCalledTimes(2);

      await release('b');
      expect(statuses()).toEqual([
        ['a', 'running'], // its own hook is still pending
        ['b', 'done'],
      ]);
    });

    it('lets the next hook in the folder run after one fails', async () => {
      afterJob.mockRejectedValueOnce(new Error('index broken')).mockResolvedValueOnce(undefined);
      queue.enqueue([update('a'), update('b')]);

      spawned(0).process.exit(0);
      spawned(1).process.exit(0);
      await flush();
      await flush();
      await flush();

      expect(afterJob).toHaveBeenCalledTimes(2);
      expect(statuses().map(([, status]) => status)).toEqual(['done', 'done']);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('downloadQueue: afterJob failed for a:'),
        expect.any(Error),
      );
    });

    it('survives a hook that throws instead of rejecting', async () => {
      afterJob.mockImplementationOnce(() => {
        throw new Error('sync boom');
      });
      const job = at(queue.enqueue([update('a')]), 0);

      spawned().process.exit(0);
      await flush();
      await flush();

      expect(queue.get(job.id)?.status).toBe('done');
      expect(consoleErrorSpy).toHaveBeenCalled();
    });

    it('frees the folder slot once its last hook is done, so a later job starts a fresh chain', async () => {
      queue.enqueue([update('a')]);
      spawned().process.exit(0);
      await flush();
      await flush();
      expect(statuses()).toEqual([['a', 'done']]);

      const release = gate();
      queue.enqueue([update('b')]);
      spawned(1).process.exit(0);
      await flush();

      expect(afterJob).toHaveBeenCalledTimes(2);
      await release('b');
      expect(statuses()).toEqual([
        ['a', 'done'],
        ['b', 'done'],
      ]);
    });
  });

  it('starts the next job when one finishes', async () => {
    queue.enqueue([request('a'), request('b')]);
    expect(spawn.calls).toHaveLength(1);

    spawned().process.exit(0);
    await flush();
    await flush();

    expect(queue.get(at(queue.list(), 0).id)?.status).toBe('done');
    expect(spawn.calls).toHaveLength(2);
    expect(spawned(1).args).toContain('https://www.youtube.com/watch?v=b');
  });

  it('calls afterJob before marking a successful job done', async () => {
    let resolveAfter: () => void = () => {
      /* replaced by the pending hook's promise executor below */
    };
    afterJob.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAfter = resolve;
        }),
    );
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.exit(0);
    await flush();

    expect(afterJob).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'a' }));
    expect(queue.get(job.id)?.status).toBe('running');

    resolveAfter();
    await flush();
    await flush();

    expect(queue.get(job.id)).toMatchObject({ status: 'done', progress: 100, exitCode: 0 });
  });

  it('still marks the job done when afterJob fails', async () => {
    afterJob.mockRejectedValue(new Error('index broken'));
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.exit(0);
    await flush();
    await flush();

    expect(queue.get(job.id)?.status).toBe('done');
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it('keeps a job cancelled while its post-job hook is still running', async () => {
    let resolveAfter: () => void = () => {
      /* replaced by the pending hook's promise executor below */
    };
    afterJob.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAfter = resolve;
        }),
    );
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.exit(0);
    await flush();
    expect(queue.get(job.id)?.status).toBe('running');

    expect(queue.cancel(job.id)).toBe(true);
    resolveAfter();
    await flush();
    await flush();

    expect(queue.get(job.id)?.status).toBe('cancelled');
  });

  it('frees the folder slot when a running job is cancelled during its hook', async () => {
    let resolveAfter: () => void = () => {
      /* replaced by the pending hook's promise executor below */
    };
    afterJob.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAfter = resolve;
        }),
    );
    queue.enqueue([request('a'), request('b')]);
    expect(spawn.calls).toHaveLength(1); // one download per folder at a time

    spawned().process.exit(0);
    await flush();
    expect(queue.cancel(at(queue.list(), 0).id)).toBe(true);
    await flush();

    // Cancelling released the folder, so the queued download must start even
    // though the finished job's hook is still pending.
    expect(spawn.calls).toHaveLength(2);
    expect(spawned(1).args).toContain('https://www.youtube.com/watch?v=b');

    resolveAfter();
    await flush();
  });

  it('marks a job as error on a non-zero exit code', async () => {
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.output('ERROR: video unavailable\n');
    spawned().process.exit(1);
    await flush();

    expect(queue.get(job.id)).toMatchObject({
      status: 'error',
      exitCode: 1,
      error: 'yt-dlp exited with code 1 after 1 attempts',
      log: ['ERROR: video unavailable'],
    });
    expect(afterJob).not.toHaveBeenCalled();
  });

  it('treats a members-only failure that exits 0 as an error, not a success', async () => {
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.output(
      "ERROR: [youtube] a: This video is available to this channel's members. Join this channel to get access to members-only content.\n",
    );
    spawned().process.exit(0);
    await flush();
    await flush();

    expect(queue.get(job.id)).toMatchObject({
      status: 'error',
      exitCode: 0,
      error: 'members-only',
    });
    expect(afterJob).not.toHaveBeenCalled();
  });

  describe('the folder record of permanent failures', () => {
    /** A real id: the record only accepts keys shaped like YouTube video ids */
    const RECORDED_ID = 'dQw4w9WgXcQ';

    /** A folder that can hold the record file, removed whatever the test does */
    async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-record-'));
      try {
        await run(dir);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    /** Poll the record until it reaches the state the test expects */
    async function waitForRecord(dir: string, predicate: (ids: string[]) => boolean): Promise<void> {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate(Object.keys((await readUnavailable(dir)).entries))) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('the record never reached the expected state');
    }

    it('remembers a video-level failure so the next enqueue can skip the video', async () => {
      await withFolder(async (dir) => {
        queue.enqueue([request(RECORDED_ID, { folderPath: dir })]);

        spawned().process.output(
          'ERROR: [youtube] x: Join this channel to get access to members-only content like this video.\n',
        );
        spawned().process.exit(0);
        await flush();

        await waitForRecord(dir, (ids) => ids.includes(RECORDED_ID));
        expect((await readUnavailable(dir)).entries[RECORDED_ID]?.code).toBe('members-only');
      });
    });

    it('does not remember a failure that waiting can fix', async () => {
      await withFolder(async (dir) => {
        const job = at(queue.enqueue([request(RECORDED_ID, { folderPath: dir })]), 0);

        spawned().process.output('ERROR: HTTP Error 429: Too Many Requests\n');
        spawned().process.exit(1);
        await flush();
        await flush();

        // The verdict is part of the same finish() the status comes from, so a
        // terminal status means the record's fate is already decided.
        expect(queue.get(job.id)?.status).toBe('error');
        await expect(readUnavailable(dir)).resolves.toEqual({ version: 1, entries: {} });
      });
    });

    it('forgets a recorded failure once the download succeeds', async () => {
      await withFolder(async (dir) => {
        await recordUnavailable(dir, [RECORDED_ID], 'members-only', Date.now());

        queue.enqueue([request(RECORDED_ID, { folderPath: dir })]);
        spawned().process.exit(0);
        await flush();

        await waitForRecord(dir, (ids) => !ids.includes(RECORDED_ID));
        await expect(readUnavailable(dir)).resolves.toEqual({ version: 1, entries: {} });
      });
    });
  });

  describe('retries', () => {
    /**
     * Past every backoff a failure can schedule. The queue draws a full-jitter
     * delay from [0, retryDelayMs * 2**attempts), so a three-attempt job with
     * retryDelayMs 5 tops out at 5 ms * 2**2 = 20 ms.
     */
    const RETRY_BACKOFF_CEILING_MS = 100;

    /** Let the fake clock deliver every due timer, immediate and microtask */
    const settle = async (): Promise<void> => {
      await vi.advanceTimersByTimeAsync(0);
    };

    /** Run the whole jittered backoff out, then let the retry start */
    const waitOutBackoff = async (): Promise<void> => {
      await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_CEILING_MS);
      await settle();
    };

    let retryQueue: DownloadQueue;
    beforeEach(() => {
      vi.useFakeTimers();
      retryQueue = new DownloadQueue({
        maxConcurrent: 1,
        maxAttempts: 3,
        retryDelayMs: 5,
        spawnFn: spawn.spawnFn,
        afterJob,
      });
    });

    afterEach(() => {
      // A backoff a test left pending must not fire into the next one.
      vi.clearAllTimers();
      vi.useRealTimers();
    });

    it('retries a failed run and succeeds on the second attempt', async () => {
      const job = at(retryQueue.enqueue([request('a')]), 0);

      spawned(0).process.exit(1);
      await settle();
      expect(retryQueue.get(job.id)?.status).toBe('running'); // waiting out the backoff

      await waitOutBackoff();
      expect(spawn.calls).toHaveLength(2);

      spawned(1).process.exit(0);
      await settle();
      await settle();
      expect(retryQueue.get(job.id)?.status).toBe('done');
    });

    it('gives up after maxAttempts failures', async () => {
      const job = at(retryQueue.enqueue([request('a')]), 0);

      spawned(0).process.exit(1);
      await settle();
      await waitOutBackoff();
      expect(spawn.calls).toHaveLength(2);

      spawned(1).process.exit(1);
      await settle();
      await waitOutBackoff();
      expect(spawn.calls).toHaveLength(3);

      spawned(2).process.exit(1);
      await settle();

      expect(spawn.calls).toHaveLength(3);
      const finalJob = retryQueue.get(job.id);
      expect(finalJob?.status).toBe('error');
      expect(finalJob?.error).toContain('after 3 attempts');
    });

    it('cancelling during the backoff stops the retry', async () => {
      const job = at(retryQueue.enqueue([request('a')]), 0);

      // Cancelled before the fake clock runs the backoff out, so the cancel
      // cannot lose a race with the jittered delay the way a real wait could.
      spawned(0).process.exit(1);
      retryQueue.cancel(job.id);

      await waitOutBackoff();

      expect(spawn.calls).toHaveLength(1);
      expect(retryQueue.get(job.id)?.status).toBe('cancelled');
    });

    it('leaves the retry queued when the queue is paused during the backoff', async () => {
      const job = at(retryQueue.enqueue([request('a')]), 0);

      // Paused before the fake clock runs the backoff out: the timer fires
      // into a paused queue, which hands the job back instead of spawning.
      spawned(0).process.exit(1);
      retryQueue.setPaused(true);

      await waitOutBackoff();

      // Pausing must not be answered by starting a fresh yt-dlp run.
      expect(spawn.calls).toHaveLength(1);
      expect(retryQueue.get(job.id)?.status).toBe('queued');

      retryQueue.setPaused(false);
      await settle();

      expect(spawn.calls).toHaveLength(2);
    });

    it('fails a members-only video at once instead of waiting out the backoff', async () => {
      const job = at(retryQueue.enqueue([request('a')]), 0);

      spawned(0).process.output(
        "ERROR: [youtube] obNLctxL3_c: This video is available to this channel's members on level: Supporter (or any higher level). Join this channel to get access to members-only content and other exclusive perks.\n",
      );
      spawned(0).process.exit(1);
      await settle();
      await waitOutBackoff();

      expect(spawn.calls).toHaveLength(1); // no second attempt
      expect(retryQueue.get(job.id)).toMatchObject({
        status: 'error',
        exitCode: 1,
        error: 'members-only',
      });
    });
  });

  it('marks a job as error when the process cannot be spawned', async () => {
    const job = at(queue.enqueue([request('a')]), 0);

    spawned().process.emit('error', new Error('spawn yt-dlp ENOENT'));
    spawned().process.exit(-2);
    await flush();

    expect(queue.get(job.id)).toMatchObject({ status: 'error', error: 'spawn yt-dlp ENOENT' });
  });

  it('parses progress but never stores progress lines in the log', () => {
    const job = at(queue.enqueue([request('a')]), 0);
    const process = spawned().process;

    process.output('[youtube] a: Downloading webpage\n');
    process.output('[download]   1.0% of 10MiB\r[download]  45.5% of 10MiB\n');
    process.output('line3\nline4\nline5\nline6\n');

    const snapshot = queue.get(job.id);
    expect(snapshot?.log).toEqual(['[youtube] a: Downloading webpage', 'line3', 'line4', 'line5', 'line6']);
    expect(snapshot?.logLineCount).toBe(5);
    expect(snapshot?.progress).toBe(45.5);
  });

  it('does not duplicate an active job for the same folder/video, even across types', () => {
    const first = at(queue.enqueue([request('a')]), 0);
    const second = at(queue.enqueue([request('a')]), 0);
    // An update racing a download would overwrite the file the download is
    // writing — the dedup spans job types on purpose.
    const update = at(queue.enqueue([request('a', { type: 'update', baseName: 'x' })]), 0);

    expect(second.id).toBe(first.id);
    expect(update.id).toBe(first.id);
    expect(queue.list()).toHaveLength(1);
  });

  it('queues a video once when one request lists it twice', () => {
    // A channel list can name a video twice, and the dedup index is built
    // once per request: it has to know the jobs that request just created
    const jobs = queue.enqueue([request('a'), request('b'), request('a', { type: 'update', baseName: 'x' })]);

    expect(at(jobs, 2).id).toBe(at(jobs, 0).id);
    expect(queue.list().map((job) => job.videoId)).toEqual(['a', 'b']);
  });

  it('cancels a queued job without spawning it', () => {
    const queued = at(queue.enqueue([request('a'), request('b')]), 1);

    expect(queue.cancel(queued.id)).toBe(true);
    expect(queue.get(queued.id)?.status).toBe('cancelled');
    expect(spawn.calls).toHaveLength(1);
    expect(mockedRemovePartialDownloads).not.toHaveBeenCalled();
  });

  it('kills a running job on cancel, sweeps its partial files and moves on to the next one', async () => {
    const running = at(queue.enqueue([request('a'), request('b')]), 0);
    spawned().process.output('[download] Destination: Video a.mp4\n');

    expect(queue.cancel(running.id)).toBe(true);
    expect(spawned().process.kill).toHaveBeenCalledWith('SIGTERM');
    await flush();
    await flush();

    expect(queue.get(running.id)?.status).toBe('cancelled');
    expect(spawn.calls).toHaveLength(2);
    expect(afterJob).not.toHaveBeenCalled();
    // Only the files this job announced: the folder holds no other job's
    // partial files at this point, and the sweep must never guess.
    expect(mockedRemovePartialDownloads).toHaveBeenCalledWith('/videos/channel-a', ['Video a.mp4']);
  });

  it('keeps the partial files of a download a shutdown interrupts, for the next boot to resume', async () => {
    // The state file keeps the job and the next boot restores it with -c;
    // sweeping its .part on the way out made that resume start at byte 0
    queue.enqueue([request('a')]);
    spawned().process.output('[download] Destination: Video a.mp4\n');

    await queue.stopForShutdown();
    await flush();
    await flush();

    expect(spawned().process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mockedRemovePartialDownloads).not.toHaveBeenCalled();
  });

  it('sweeps the partial files of a download cancelled while it waited to retry', async () => {
    // In the backoff the job has no process, so no close handler would ever
    // run the sweep for it
    vi.useFakeTimers();
    try {
      queue = new DownloadQueue({ maxAttempts: 2, retryDelayMs: 60_000, spawnFn: spawn.spawnFn, afterJob });
      const [job] = queue.enqueue([request('a')]);
      spawned().process.output('[download] Destination: Video a.mp4\n');
      spawned().process.exit(1);
      await vi.advanceTimersByTimeAsync(0);

      queue.cancel(job?.id ?? '');
      await vi.advanceTimersByTimeAsync(0);

      expect(mockedRemovePartialDownloads).toHaveBeenCalledWith('/videos/channel-a', ['Video a.mp4']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the partial files of a download waiting to retry when the server shuts down', async () => {
    vi.useFakeTimers();
    try {
      queue = new DownloadQueue({ maxAttempts: 2, retryDelayMs: 60_000, spawnFn: spawn.spawnFn, afterJob });
      queue.enqueue([request('a')]);
      spawned().process.output('[download] Destination: Video a.mp4\n');
      spawned().process.exit(1);
      await vi.advanceTimersByTimeAsync(0);

      await queue.stopForShutdown();
      await vi.advanceTimersByTimeAsync(0);

      expect(mockedRemovePartialDownloads).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sweeps the partial files of a download the user cancelled just before a shutdown', async () => {
    // Its process only exits during the shutdown drain; the job is gone from
    // the state file, so nothing would ever resume or remove its files
    const [job] = queue.enqueue([request('a')]);
    spawned().process.output('[download] Destination: Video a.mp4\n');
    spawned().process.kill = vi.fn(() => true);

    queue.cancel(job?.id ?? '');
    await queue.stopForShutdown();
    spawned().process.emit('close', null);
    await flush();

    expect(mockedRemovePartialDownloads).toHaveBeenCalledWith('/videos/channel-a', ['Video a.mp4']);
  });

  it('sweeps a download cancelled after the paused queue put it back as queued', async () => {
    // Its backoff ran out while the queue was paused: no timer and no
    // process are left, so no close handler will ever clean up after it
    vi.useFakeTimers();
    try {
      queue = new DownloadQueue({ maxAttempts: 2, retryDelayMs: 1000, spawnFn: spawn.spawnFn, afterJob });
      const [job] = queue.enqueue([request('a')]);
      spawned().process.output('[download] Destination: Video a.mp4\n');
      spawned().process.exit(1);
      await vi.advanceTimersByTimeAsync(0);
      queue.setPaused(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(queue.get(job?.id ?? '')?.status).toBe('queued');

      queue.cancel(job?.id ?? '');
      await vi.advanceTimersByTimeAsync(0);

      expect(mockedRemovePartialDownloads).toHaveBeenCalledWith('/videos/channel-a', ['Video a.mp4']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds the folder slot until the cancelled process really exits', async () => {
    const enqueued = queue.enqueue([request('a'), request('b')]);
    const child = spawned(0).process;
    // SIGTERM was sent, but the process is still merging: it has not closed yet
    child.kill = vi.fn(() => true);

    expect(queue.cancel(at(enqueued, 0).id)).toBe(true);

    // The next download in the folder appends to the same archive.txt, so it
    // waits for the process that is still alive instead of starting now.
    expect(spawn.calls).toHaveLength(1);

    child.exit(null);
    await flush();

    expect(spawn.calls).toHaveLength(2);
  });

  it('sweeps only the partial files of the cancelled job, not the next job ones', async () => {
    const folderPath = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-cancel-'));
    mockedRemovePartialDownloads.mockImplementation(realFsUtils.removePartialDownloads);
    try {
      const enqueued = queue.enqueue([request('a', { folderPath }), request('b', { folderPath })]);
      // yt-dlp announces the file it is writing before it starts writing
      spawned(0).process.output('[download] Destination: Job a.mp4\n');
      const partialOf = (name: string) => path.join(folderPath, name);
      await Promise.all([
        fs.writeFile(partialOf('Job a.mp4.part'), 'a'),
        fs.writeFile(partialOf('Job b.mp4.part'), 'b'),
      ]);

      queue.cancel(at(enqueued, 0).id);
      await waitForFile(() => !existsSync(partialOf('Job a.mp4.part')));

      expect(existsSync(partialOf('Job b.mp4.part'))).toBe(true);
    } finally {
      mockedRemovePartialDownloads.mockReset();
      await fs.rm(folderPath, { recursive: true, force: true });
    }
  });

  it('sweeps the partial files of a destination line split across two chunks', async () => {
    const folderPath = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-cancel-split-'));
    mockedRemovePartialDownloads.mockImplementation(realFsUtils.removePartialDownloads);
    try {
      const enqueued = queue.enqueue([request('a', { folderPath }), request('b', { folderPath })]);
      const child = spawned(0).process;
      child.output('[download] Destin');
      child.output('ation: Job a.mp4\n');
      const partialPath = path.join(folderPath, 'Job a.mp4.part');
      const otherPath = path.join(folderPath, 'Job b.mp4.part');
      await Promise.all([fs.writeFile(partialPath, 'a'), fs.writeFile(otherPath, 'b')]);

      queue.cancel(at(enqueued, 0).id);

      await waitForFile(() => !existsSync(partialPath));

      expect(existsSync(otherPath)).toBe(true);
    } finally {
      mockedRemovePartialDownloads.mockReset();
      await fs.rm(folderPath, { recursive: true, force: true });
    }
  });

  it('kills a hung job after the idle timeout and retries it as a transient failure', async () => {
    // One second is the floor of both watchdog windows, so this is the
    // shortest idle timeout a caller can ask for; the queue checks it every
    // `idleTimeoutMs / 4`, and the idle test is "more than", not "at least".
    const IDLE_TIMEOUT_MS = 1000;
    const WATCHDOG_CHECK_MS = IDLE_TIMEOUT_MS / 4;

    vi.useFakeTimers();
    try {
      const watchdogQueue = new DownloadQueue({
        maxConcurrent: 1,
        maxAttempts: 2,
        retryDelayMs: 5,
        idleTimeoutMs: IDLE_TIMEOUT_MS,
        spawnFn: spawn.spawnFn,
        afterJob,
      });
      const job = at(watchdogQueue.enqueue([request('a')]), 0);

      // No output ever arrives: the first check past the whole window SIGTERMs
      // the process group. The window is advanced on the fake clock, so the
      // assertion lands on the kill the watchdog made, not on a poll that
      // happened to see it.
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS + WATCHDOG_CHECK_MS);
      expect(spawned().process.kill.mock.calls.some(([signal]) => signal === 'SIGTERM')).toBe(true);

      // The SIGTERM closes the process with a null code and the queue retries
      // the job like any transient failure, after the jittered backoff.
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(0);

      expect(watchdogQueue.get(job.id)?.status).toBe('running');
      expect(spawn.calls.length).toBe(2);
      // The hung attempt must not have run the success hook
      expect(afterJob).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not kill a healthy job when the watchdog timeouts are not positive', async () => {
    vi.useFakeTimers();
    try {
      // This test's fake process closes the moment it is killed. The usual
      // deferred close would leave a zero-delay watchdog interval firing
      // inside the same tick, and a broken clamp would spin the fake clock
      // instead of failing the assertion below.
      const closeOnKill = (command: string, args: string[], options: { cwd: string }): FakeProcess => {
        const child = spawn.spawnFn(command, args, options);
        child.kill = vi.fn((signal?: NodeJS.Signals) => {
          child.emit('close', signal === 'SIGTERM' ? null : 0);
          return true;
        });
        return child;
      };
      const clampedQueue = new DownloadQueue({
        maxConcurrent: 1,
        idleTimeoutMs: 0,
        maxJobDurationMs: 0,
        spawnFn: closeOnKill,
        afterJob,
      });
      const job = at(clampedQueue.enqueue([request('a')]), 0);

      // Unclamped, `setInterval(fn, 0)` and `setTimeout(fn, 0)` fire on the
      // first tick and `Date.now() - lastOutputAt > 0` is already true, so a
      // process that is alive and simply quiet gets SIGTERMed right away.
      // The advance lands on the first tick and on every check after it.
      await vi.advanceTimersByTimeAsync(999);

      expect(spawned().process.kill).not.toHaveBeenCalled();
      expect(clampedQueue.get(job.id)?.status).toBe('running');
      // Drop the armed watchdog before it fires at the floor a second later:
      // the retry that kill would trigger outlives the test.
      clampedQueue.clear();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('returns false when cancelling an unknown or finished job', async () => {
    const job = at(queue.enqueue([request('a')]), 0);
    spawned().process.exit(1);
    await flush();
    expect(queue.cancel(job.id)).toBe(false);
    expect(queue.cancel('nope')).toBe(false);
  });

  it('holds queued jobs while paused and starts them on resume', async () => {
    // downloads are exclusive per folder, so spread them across folders
    queue.enqueue([request('a'), request('b', { folderPath: '/videos/channel-b' })]);
    queue.setPaused(true);
    queue.enqueue([request('c', { folderPath: '/videos/channel-c' })]);
    await flush();

    expect(spawn.calls).toHaveLength(2); // a and b were already running
    expect(spawn.calls[2]).toBeUndefined();

    queue.setPaused(false);
    spawned(0).process.exit(0); // free a slot — c may start once unpaused
    await flush();

    expect(spawn.calls).toHaveLength(3);
  });

  it('does not start queued jobs while paused, even when a slot frees up', async () => {
    queue.enqueue([
      request('a'),
      request('b', { folderPath: '/videos/channel-b' }),
      request('c', { folderPath: '/videos/channel-c' }),
    ]);
    queue.setPaused(true);

    spawned(0).process.exit(0);
    await flush();

    expect(spawn.calls).toHaveLength(2); // c still waiting for the resume
  });

  it('clearFinished drops finished and cancelled jobs and keeps active ones', () => {
    const enqueued = queue.enqueue([request('a'), request('b')]);
    const running = at(enqueued, 0);
    const queued = at(enqueued, 1);

    expect(queue.cancel(queued.id)).toBe(true);
    expect(queue.clearFinished()).toBe(1);

    const jobs = queue.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(running.id);
    expect(queue.clearFinished()).toBe(0);
  });

  it('cancelAll cancels active jobs, optionally only for one folder', () => {
    queue.enqueue([request('a'), request('b'), request('c', { folderPath: '/videos/channel-b' })]);

    expect(queue.cancelAll('/videos/channel-a')).toBe(2);
    expect(queue.list().map((job) => job.status)).toEqual(['cancelled', 'cancelled', 'running']);
  });

  it('cancelAll never starts a job it is about to cancel', () => {
    queue.enqueue([update('a'), update('b'), update('c'), update('d'), update('e')]);
    expect(spawn.calls).toHaveLength(3); // update limit of 3

    expect(queue.cancelAll('/videos/channel-a')).toBe(5);

    // a slot freed by one cancellation must not go to a job the same call cancels next
    expect(spawn.calls).toHaveLength(3);
    expect(statuses()).toEqual([
      ['a', 'cancelled'],
      ['b', 'cancelled'],
      ['c', 'cancelled'],
      ['d', 'cancelled'],
      ['e', 'cancelled'],
    ]);
  });

  it('filters list by folder and returns copies', () => {
    queue.enqueue([request('a'), request('c', { folderPath: '/videos/channel-b' })]);

    const listed = queue.list('/videos/channel-b');
    expect(listed.map((job) => job.videoId)).toEqual(['c']);

    at(listed, 0).log.push('mutated');
    expect(queue.get(at(listed, 0).id)?.log).toEqual([]);
  });

  it('emits job events on every status/log change', async () => {
    const events: Array<[string, string]> = [];
    queue.on('job', (job: QueueJob) => events.push([job.videoId, job.status]));

    queue.enqueue([request('a')]);
    spawned().process.output('hello\n');
    spawned().process.exit(0);
    await flush();
    await flush();

    expect(events).toEqual([
      ['a', 'queued'],
      ['a', 'running'],
      ['a', 'running'], // log line
      ['a', 'done'],
    ]);
  });

  it('prunes finished jobs older than the retention window', async () => {
    const shortQueue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob,
      retainFinishedMs: 1000,
      maxAttempts: 1,
    });
    const job = at(shortQueue.enqueue([request('a')]), 0);
    spawned().process.exit(1);
    await flush();

    shortQueue.prune(Date.now() + 500);
    expect(shortQueue.get(job.id)).toBeDefined();

    shortQueue.prune(Date.now() + 5000);
    expect(shortQueue.get(job.id)).toBeUndefined();
  });

  describe('scheduling', () => {
    // start() can refuse a job before any spawn: a stem that is not a single
    // path segment, an update without the stem it rewrites. The job then
    // finishes as an error from inside the pump (the loop that starts queued
    // jobs), that finish calls the pump again, and the limits have to hold
    // through that nested call.
    it('keeps both download limits when the pump starts a job that is refused', () => {
      queue.enqueue([
        request('a', { folderPath: '/videos/channel-b', baseName: '../escape' }),
        request('b', { folderPath: '/videos/channel-c' }),
        request('c', { folderPath: '/videos/channel-d' }),
        request('d', { folderPath: '/videos/channel-c' }),
      ]);

      expect(statuses()).toEqual([
        ['a', 'error'],
        ['b', 'running'],
        ['c', 'running'],
        ['d', 'queued'], // two downloads run, and one of them holds channel-c
      ]);
      expect(spawn.calls.map((call) => call.cwd)).toEqual(['/videos/channel-c', '/videos/channel-d']);
    });

    it('keeps the update limit when the pump starts a job that is refused', () => {
      queue.enqueue([request('a', { type: 'update' }), update('b'), update('c'), update('d'), update('e')]);

      expect(statuses()).toEqual([
        ['a', 'error'],
        ['b', 'running'],
        ['c', 'running'],
        ['d', 'running'],
        ['e', 'queued'],
      ]);
    });

    it('keeps each transition linear in the size of the backlog', async () => {
      // A channel backfill queues every video of the channel in one request,
      // and backlogs of 6,000 jobs happen. The pump used to scan the whole
      // queue once per queued job, so a transition cost the square of the
      // backlog: about a second of blocked event loop at that size.
      const backlog = [
        ...Array.from({ length: 3_000 }, (_, i) => request(`d${i}`)),
        ...Array.from({ length: 1_500 }, (_, i) => update(`u${i}`, { folderPath: '/videos/channel-b' })),
      ];
      const runningDownloads = () => queue.list().filter((job) => job.type === 'download' && job.status === 'running');

      const started = performance.now();
      queue.enqueue(backlog);
      spawned(0).process.exit(0); // the running download finishes
      spawned(1).process.exit(0); // and so does an update
      for (let tick = 0; tick < 5; tick += 1) {
        await flush();
      }
      queue.cancel(at(runningDownloads(), 0).id);
      for (let tick = 0; tick < 5; tick += 1) {
        await flush();
      }
      queue.enqueue([request('late')]);
      const elapsed = performance.now() - started;

      expect(runningDownloads().map((job) => job.videoId)).toEqual(['d2']);
      expect(queue.list().filter((job) => job.type === 'update' && job.status === 'running')).toHaveLength(3);
      expect(elapsed).toBeLessThan(1_000);
    });
  });
});

describe('queue state persistence', () => {
  let stateFile: string;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-state-'));
    stateFile = path.join(dir, 'state.json');
    vi.clearAllMocks();
    mockedWriteTextAtomic.mockImplementation(realFsUtils.writeTextAtomic);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // The queue writes its state fire-and-forget in the background, so a
    // rename can still be creating files while the directory is removed,
    // and the rmdir step fails with ENOTEMPTY. Let fs.rm retry briefly
    // instead of racing the write.
    await fs.rm(path.dirname(stateFile), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const silentAfterJob = (): Mock<(job: QueueJob) => Promise<void>> => vi.fn().mockResolvedValue(undefined);

  /** Persisted writes are fire-and-forget — poll until the state satisfies the predicate. */
  const waitForState = async (predicate: (state: { paused?: boolean; jobs?: QueueJob[] }) => boolean) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (predicate(JSON.parse(await fs.readFile(stateFile, 'utf-8')))) {
          return;
        }
      } catch {
        // not written yet
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('state file never reached the expected shape');
  };

  it('persists active jobs on enqueue and clears them once they finish', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.enqueue([request('a')]);

    await waitForState((state) => (state.jobs ?? []).some((job) => job.videoId === 'a'));
    const persisted = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as { paused?: boolean; jobs?: QueueJob[] };
    const persistedJob = at(persisted.jobs ?? [], 0);
    expect(persistedJob.folderPath).toBe('/videos/channel-a');
    // Only what a restart needs: the log tail and the live status stay out of
    // the file, which is rewritten on every transition.
    expect(Object.keys(persistedJob).sort()).toEqual(['folderPath', 'title', 'type', 'videoId', 'videoUrl']);

    at(spawn.calls, 0).process.exit(0);
    await waitForState((state) => (state.jobs ?? []).length === 0);
  });

  it('writes one snapshot for a burst of transitions', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
      maxConcurrent: 50,
    });
    queue.enqueue(Array.from({ length: 50 }, (_, index) => request(`v${index}`, { folderPath: `/videos/f${index}` })));
    await waitForState((state) => (state.jobs ?? []).length === 50);
    const writesBefore = mockedWriteTextAtomic.mock.calls.length;

    // Every job fails in the same tick: 50 transitions, and a snapshot holds
    // the whole queue, so one write per transition does not scale.
    for (const call of spawn.calls) {
      call.process.exit(1);
    }
    await queue.whenPersisted();

    expect(mockedWriteTextAtomic.mock.calls.length - writesBefore).toBe(1);
    // The snapshot that landed is the LAST state, not the first one
    await waitForState((state) => (state.jobs ?? []).length === 0);
  });

  it('does not rewrite a snapshot that did not change', async () => {
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.enqueue([request('a')]);
    await queue.whenPersisted();
    const writes = mockedWriteTextAtomic.mock.calls.length;

    // The same job again: deduplicated, and the persisted shape did not move
    queue.enqueue([request('a')]);
    await queue.whenPersisted();

    expect(mockedWriteTextAtomic.mock.calls.length).toBe(writes);
  });

  it('flushes the pending snapshot when a caller waits for it', async () => {
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });

    queue.enqueue([request('a')]);
    // A cancel route awaits this: a reboot right after the response must not
    // restore a job the user just dropped, so the write cannot wait out the
    // coalescing window.
    await queue.whenPersisted();

    const persisted = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as { jobs?: QueueJob[] };
    expect((persisted.jobs ?? []).map((job) => job.videoId)).toEqual(['a']);
  });

  it('persists the paused flag', async () => {
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
    });
    queue.setPaused(true);
    await waitForState((state) => state.paused === true);
  });

  it('drops a cancelled running job from the persisted state', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    const job = at(queue.enqueue([request('a')]), 0);
    await waitForState((state) => (state.jobs ?? []).some((entry) => entry.videoId === 'a'));

    queue.cancel(job.id);

    // A reboot must not resurrect a job the user cancelled while it ran.
    await waitForState((state) => (state.jobs ?? []).length === 0);
  });

  it('writes one snapshot for a cancelAll, however many jobs it cancels', async () => {
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.enqueue(Array.from({ length: 50 }, (_, index) => request(`v${index}`)));
    await waitForState((state) => (state.jobs ?? []).length === 50);
    const writesBefore = mockedWriteTextAtomic.mock.calls.length;

    expect(queue.cancelAll('/videos/channel-a')).toBe(50);
    await waitForState((state) => (state.jobs ?? []).length === 0);

    // Every snapshot holds the whole queue, so a write per cancelled job does
    // not scale to a channel with thousands of queued jobs.
    expect(mockedWriteTextAtomic.mock.calls.length - writesBefore).toBe(1);
  });

  it('keeps the interrupted jobs in the state file when the server shuts down', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.enqueue([request('a'), request('b')]);
    await waitForState((state) => (state.jobs ?? []).length === 2);
    const writesBefore = mockedWriteTextAtomic.mock.calls.length;

    queue.stopForShutdown();
    await queue.waitForIdle(1000);

    expect(at(spawn.calls, 0).process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mockedWriteTextAtomic.mock.calls.length).toBe(writesBefore);
    // The next boot re-enqueues both jobs instead of starting with an empty queue.
    const persisted = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as { jobs?: QueueJob[] };
    expect((persisted.jobs ?? []).map((job) => job.videoId)).toEqual(['a', 'b']);
  });

  it('persists a job enqueued inside the coalescing window when the server shuts down', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.enqueue([request('a')]);
    await waitForState((state) => (state.jobs ?? []).length === 1);

    // Inside the coalescing window: no snapshot of 'b' has reached the file
    // yet, and the shutdown tears the queue down before the timer fires.
    queue.enqueue([request('b')]);

    await queue.stopForShutdown();

    expect(spawn.calls).toHaveLength(1); // 'a' was the only one running
    expect(queue.list().map((job) => job.status)).toEqual(['cancelled', 'cancelled']);
    // Both the job that was running and the one enqueued a moment before the
    // shutdown are work the next boot has to resume, so neither may read as
    // cancelled in the state file the killed queue leaves behind.
    const persisted = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as { jobs?: QueueJob[] };
    expect((persisted.jobs ?? []).map((job) => job.videoId)).toEqual(['a', 'b']);
  });

  it('records a cancel that lands while an older snapshot is still being written', async () => {
    // The state writer skips a snapshot equal to the previous one. It compared
    // each snapshot with the last write that had finished, not with the last
    // one queued: a cancel whose snapshot matched the file as it was before the
    // write in flight was skipped, and the job came back after the next restart.
    const writes: Array<{ text: string; release: () => void }> = [];
    mockedWriteTextAtomic.mockImplementation(
      (_file, text) =>
        new Promise<void>((resolve) => {
          writes.push({ text, release: resolve });
        }),
    );
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.setPaused(true);
    const paused = queue.whenPersisted();
    await flush();
    writes[0]?.release();
    await paused;

    const [job] = queue.enqueue([request('a')]);
    const enqueued = queue.whenPersisted();
    await flush();
    // The enqueue snapshot is in flight when the cancel comes
    queue.cancel(job?.id ?? '');
    const cancelled = queue.whenPersisted();
    for (let round = 0; round < 5; round += 1) {
      for (const write of writes) {
        write.release();
      }
      await flush();
    }
    await Promise.all([enqueued, cancelled]);

    const last = JSON.parse(writes.at(-1)?.text ?? '{}') as { jobs?: QueueJob[] };
    expect(last.jobs).toEqual([]);
  });

  it('writes a snapshot again after the write that carried it failed', async () => {
    let fail = true;
    mockedWriteTextAtomic.mockImplementation(async (file, text) => {
      if (fail) {
        fail = false;
        throw new Error('EIO: i/o error');
      }
      await realFsUtils.writeTextAtomic(file, text);
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const queue = new DownloadQueue({
        spawnFn: createFakeSpawn().spawnFn,
        afterJob: silentAfterJob(),
        stateFile,
        maxAttempts: 1,
      });

      queue.setPaused(true);
      await queue.whenPersisted();
      // The same snapshot again: it never landed, so it must not be skipped
      queue.setPaused(false);
      queue.setPaused(true);
      await queue.whenPersisted();

      const state = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as { paused?: boolean };
      expect(state.paused).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('serializes state writes so an older snapshot cannot land after a newer one', async () => {
    // Every write returns a promise we resolve by hand, so the test controls
    // exactly when each one completes.
    const writes: Array<{ text: string; release: () => void }> = [];
    mockedWriteTextAtomic.mockImplementation(
      (_file, text) =>
        new Promise<void>((resolve) => {
          writes.push({ text, release: resolve });
        }),
    );

    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    queue.setPaused(true);
    const paused = queue.whenPersisted();
    await flush();
    expect(mockedWriteTextAtomic).toHaveBeenCalledTimes(1);
    expect((JSON.parse(writes[0]?.text ?? '{}') as { jobs?: QueueJob[] }).jobs).toHaveLength(0);

    // The pause write is still in flight, so the enqueue snapshot must wait.
    // Writing both at once would let the older, job-less snapshot rename over
    // the newer one and resurrect stale state after a reboot.
    queue.enqueue([request('a')]);
    const enqueued = queue.whenPersisted();
    await flush();
    expect(mockedWriteTextAtomic).toHaveBeenCalledTimes(1);

    // Only once the pause write is done may the enqueue snapshot go out
    writes[0]?.release();
    await flush();
    expect(mockedWriteTextAtomic).toHaveBeenCalledTimes(2);
    const enqueueState = JSON.parse(writes[1]?.text ?? '{}') as { paused?: boolean; jobs?: QueueJob[] };
    expect(enqueueState.paused).toBe(true);
    expect(enqueueState.jobs).toHaveLength(1);
    expect(enqueueState.jobs?.[0]?.videoId).toBe('a');
    writes[1]?.release();
    await Promise.all([paused, enqueued]);
  });

  it('restores jobs as queued, honors the paused flag and skips corrupt entries', async () => {
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          {
            folderPath: '/videos/channel-a',
            videoId: 'a',
            videoUrl: 'https://www.youtube.com/watch?v=a',
            title: 'A',
            type: 'download',
          },
          { folderPath: '/videos/channel-a', videoId: 'b', type: 'update', baseName: '20240101_b' },
          null,
          7,
          { folderPath: 42, videoId: 'c' },
          { folderPath: '/videos/channel-a' },
        ],
      }),
    );

    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    await expect(restoreQueueState(queue, stateFile)).resolves.toBe(2);

    const jobs = queue.list('/videos/channel-a');
    expect(jobs.map((job) => [job.videoId, job.type, job.status])).toEqual([
      ['a', 'download', 'queued'],
      ['b', 'update', 'queued'],
    ]);
    expect(spawn.spawnFn).not.toHaveBeenCalled();
  });

  it('sweeps the staging directories of the library and of the restored jobs before any job runs', async () => {
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        jobs: [{ folderPath: '/videos/channel-a', videoId: 'b', type: 'update', baseName: '20240101_b' }],
      }),
    );
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({ spawnFn: spawn.spawnFn, afterJob: silentAfterJob(), stateFile, maxAttempts: 1 });
    const enqueue = vi.spyOn(queue, 'enqueue');

    await restoreQueueState(queue, stateFile, ['/videos/channel-a', '/videos/channel-b']);

    expect(mockedSweepStagingDirs).toHaveBeenCalledWith(['/videos/channel-a', '/videos/channel-b']);
    expect(mockedSweepStagingDirs.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0] ?? 0);
  });

  it('returns 0 when the state file is missing or unparseable', async () => {
    await expect(restoreQueueState(new DownloadQueue({ stateFile }), stateFile)).resolves.toBe(0);

    await fs.writeFile(stateFile, '{not json');
    await expect(restoreQueueState(new DownloadQueue({ stateFile }), stateFile)).resolves.toBe(0);
  });

  it('skips restored jobs whose folder path is not absolute and normalised', async () => {
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          { folderPath: 'videos/channel-a', videoId: 'relative' },
          { folderPath: '/videos/../etc', videoId: 'traversal' },
          { folderPath: '/videos/channel-a/', videoId: 'trailing-slash' },
          { folderPath: '', videoId: 'empty' },
          { folderPath: '/videos/channel-a', videoId: '' },
          { folderPath: '/videos/channel-a', videoId: 'ok' },
        ],
      }),
    );

    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });

    await expect(restoreQueueState(queue, stateFile)).resolves.toBe(1);
    expect(queue.list().map((job) => job.videoId)).toEqual(['ok']);
    expect(spawn.spawnFn).not.toHaveBeenCalled();
  });

  it('drops a restored update job whose baseName could leave the folder', async () => {
    // The state file is written by us but read by hand-edited accident too, and
    // the stem ends up in yt-dlp's -o template. An update job without a usable
    // stem cannot be performed at all, so it is dropped rather than repaired;
    // a download job ignores the field and keeps working.
    vi.spyOn(logger, 'warn').mockImplementation(() => {
      /* the drop is the assertion */
    });
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          { folderPath: '/videos/channel-a', videoId: 'good', type: 'update', baseName: '20240101_good' },
          { folderPath: '/videos/channel-a', videoId: 'escape', type: 'update', baseName: '../../etc/passwd' },
          { folderPath: '/videos/channel-a', videoId: 'slash', type: 'update', baseName: 'sub/dir' },
          { folderPath: '/videos/channel-a', videoId: 'empty', type: 'update', baseName: '' },
          { folderPath: '/videos/channel-a', videoId: 'download', baseName: 'sub/dir' },
        ],
      }),
    );

    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });

    await expect(restoreQueueState(queue, stateFile)).resolves.toBe(2);

    const restored = queue.list('/videos/channel-a');
    expect(restored.map((job) => [job.videoId, job.baseName])).toEqual([
      ['good', '20240101_good'],
      ['download', undefined],
    ]);
    expect(spawn.spawnFn).not.toHaveBeenCalled();
  });

  it('rebuilds the video URL from the id instead of trusting the state file', async () => {
    // The enqueue route canonicalises the URL (and refuses anything that is
    // not a YouTube host); restore is the one path where a hand-edited file
    // could point yt-dlp somewhere else, so it canonicalises too.
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          {
            folderPath: '/videos/channel-a',
            videoId: 'dQw4w9WgXcQ',
            videoUrl: 'file:///etc/passwd',
          },
          {
            folderPath: '/videos/channel-a',
            videoId: 'aaaaaaaaaaa',
            videoUrl: 'http://169.254.169.254/latest/meta-data/',
          },
          {
            folderPath: '/videos/channel-a',
            videoId: 'bbbbbbbbbbb',
            videoUrl: 'https://www.youtube.com/watch?v=bbbbbbbbbbb&list=PLsmuggled',
          },
        ],
      }),
    );

    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });

    await expect(restoreQueueState(queue, stateFile)).resolves.toBe(3);
    expect(queue.list('/videos/channel-a').map((job) => job.videoUrl)).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      'https://www.youtube.com/watch?v=bbbbbbbbbbb',
    ]);
  });

  it('drops restored options that do not parse and keeps the jobs', async () => {
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          { folderPath: '/videos/channel-a', videoId: 'broken', options: { maxHeight: '2160p' } },
          {
            folderPath: '/videos/channel-a',
            videoId: 'good',
            options: { maxHeight: 1080, subLangs: ['pl'], writeComments: false, extraArgs: ['--no-playlist'] },
          },
        ],
      }),
    );

    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });

    await expect(restoreQueueState(queue, stateFile)).resolves.toBe(2);
    const jobs = queue.list('/videos/channel-a');
    expect(jobs.map((job) => job.videoId)).toEqual(['broken', 'good']);
    // Unparseable options fall back to the folder defaults at spawn time
    // instead of reaching buildYtDlpArgs as an unvalidated cast.
    expect(at(jobs, 0).options).toBeUndefined();
    expect(at(jobs, 1).options).toEqual({
      maxHeight: 1080,
      subLangs: ['pl'],
      writeComments: false,
      extraArgs: ['--no-playlist'],
    });
  });

  it('a folder cancelled after restore stays cancelled on the next boot', async () => {
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        paused: true,
        jobs: [
          { folderPath: '/videos/channel-a', videoId: 'a', type: 'download' },
          { folderPath: '/videos/channel-a', videoId: 'b', type: 'download' },
          { folderPath: '/videos/channel-b', videoId: 'c', type: 'download' },
        ],
      }),
    );

    const first = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    await expect(restoreQueueState(first, stateFile)).resolves.toBe(3);
    expect(first.cancelAll('/videos/channel-a')).toBe(2);
    await first.whenPersisted();

    const second = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      stateFile,
      maxAttempts: 1,
    });
    await expect(restoreQueueState(second, stateFile)).resolves.toBe(1);
    expect(second.list('/videos/channel-a')).toEqual([]);
    expect(second.list('/videos/channel-b').map((job) => job.videoId)).toEqual(['c']);
  });

  it('waitForIdle resolves once the last child process is gone', async () => {
    const spawn = createFakeSpawn();
    const queue = new DownloadQueue({
      spawnFn: spawn.spawnFn,
      afterJob: silentAfterJob(),
      maxAttempts: 1,
    });
    queue.enqueue([request('a')]);

    let resolved = false;
    const waiting = queue.waitForIdle(5000).then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);

    at(spawn.calls, 0).process.exit(0);
    await waiting;
    expect(resolved).toBe(true);
  });

  it('waitForIdle gives up after the timeout with a live child', async () => {
    const queue = new DownloadQueue({
      spawnFn: createFakeSpawn().spawnFn,
      afterJob: silentAfterJob(),
      maxAttempts: 1,
    });
    queue.enqueue([request('a')]);

    await expect(queue.waitForIdle(50)).resolves.toBeUndefined();
    expect(at(queue.list(), 0).status).toBe('running');
  });
});

describe('readConcurrency', () => {
  it.each([
    ['an unset variable', undefined, 2],
    ['an empty string', '', 2],
    ['a positive integer', '10', 10],
    ['a number with trailing garbage', '4x', 4],
    ['zero', '0', 2],
    ['a negative number', '-3', 2],
    ['a fraction below one', '0.5', 2],
    ['text', 'many', 2],
  ])('reads %s (%p) as %i', (_label, value, expected) => {
    expect(readConcurrency(value, 2)).toBe(expected);
  });
});
