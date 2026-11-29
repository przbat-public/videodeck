import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DownloadOptions, JobStatus, JobType, QueueJob, QueueListJob, QueueSummary } from '@videodeck/shared/api';
import { extractYtDlpProgress, isYtDlpProgressLine } from '@videodeck/shared/progress';
import { removePartialDownloads, writeTextAtomic } from '../../utils/fsUtils';
import { logger } from '../../utils/logger';
import { describeError } from '../../utils/logThrottle';
import { stripUndefined } from '../../utils/objectUtils';
import { DEFAULT_DOWNLOAD_OPTIONS } from '../folderConfig';
import { adoptOriginalSubtitlesInPlace } from '../originalSubtitles';
import {
  commitStagedRefresh,
  removeStaging,
  stagedCommentsInterrupted,
  sweepStagingDirs,
  usesStaging,
} from '../refreshStaging';
import { clearUnavailable, recordUnavailable } from '../unavailableVideos';
import { buildYtDlpArgs, resolveYtDlpCommand } from '../ytdlp';
import { detectPermanentFailure } from '../ytdlpFailures';
import { PERSIST_COALESCE_MS, QUEUE_STATE_FILE, toEnqueueRequest, toPersistedJob } from './persistence';
import { indexChangedVideos } from './postJobIndexing';
import { killProcessGroup } from './watchdog';

/**
 * Server-side yt-dlp job queue.
 *
 * Jobs live and run independently of HTTP requests: closing a browser tab no
 * longer kills a half-finished download.
 *
 * Two job types, each with its own concurrency limit:
 *  - `download`: full download with `--download-archive archive.txt`, so a
 *    video whose title changed on YouTube is never downloaded twice. At most
 *    `maxConcurrent` at a time and only one per folder, because every
 *    download appends to that folder's archive.txt.
 *  - `update`: metadata-only refresh (`--skip-download`) of the *existing*
 *    stem, so no second set of files appears under a new title. yt-dlp
 *    writes into a staging directory, `.videodeck-staging/<jobId>/` in the
 *    channel folder, and refreshStaging.ts merges the result into the
 *    video's existing files instead of letting yt-dlp write over them. At
 *    most `maxConcurrentUpdates` at a time, any number per folder: each one
 *    touches only its own files.
 *
 * The hook that runs after a job rewrites the folder index, so hooks run one
 * at a time per folder whatever the number of yt-dlp processes.
 *
 * docs/API.md (section Downloading from YouTube) draws how a queued job gets
 * its slot.
 *
 * `QueueJob` (the snapshot sent to clients) is defined in shared/api.ts.
 *
 * This module is the core: job lifecycle, the spawn call, the log buffer, the
 * event emitter, the class and the singleton. Persistence, the watchdog and
 * post-job indexing live in the sibling modules, which hold no queue state of
 * their own.
 */

export interface EnqueueRequest {
  folderPath: string;
  videoId: string;
  videoUrl: string;
  title?: string;
  type: JobType;
  baseName?: string;
  options?: DownloadOptions;
  /**
   * Repair jobs only: whether this run refreshes the comment section. The
   * sidecars a repair usually goes after are the cheap ones, and pulling the
   * comments of a whole channel is what makes a metadata run slow and gets it
   * rate-limited, so it is a per-request decision rather than a folder default.
   */
  writeComments?: boolean;
}

/** The part of `ChildProcess` the queue relies on (tests pass fakes) */
export interface SpawnedProcess {
  stdout: Pick<EventEmitter, 'on'> | null;
  stderr: Pick<EventEmitter, 'on'> | null;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: (code: number | null) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
  pid?: number;
}

export type SpawnFn = (command: string, args: string[], options: { cwd: string; detached?: boolean }) => SpawnedProcess;

export interface DownloadQueueOptions {
  /** Running `download` jobs at once (default 2) */
  maxConcurrent?: number;
  /** Running `update` jobs at once (default 2) */
  maxConcurrentUpdates?: number;
  logTail?: number;
  /** Keep finished jobs for this long before pruning (ms) */
  retainFinishedMs?: number;
  /** How many times a failed yt-dlp run is retried (default 3) */
  maxAttempts?: number;
  /** Base of the retry backoff (ms, default 30 s; grows exponentially with jitter) */
  retryDelayMs?: number;
  /** Kill a job that produced no output for this long (ms, default 10 min, floor 1 s) */
  idleTimeoutMs?: number;
  /** Kill a job that outlived this wall-clock limit (ms, default 8 h, floor 1 s) */
  maxJobDurationMs?: number;
  spawnFn?: SpawnFn;
  /** Called after a job finishes successfully (default: refresh folder index) */
  afterJob?: (job: QueueJob) => Promise<void>;
  ytDlpPath?: string;
  /** Persist the active jobs (and the paused flag) to this file for restarts */
  stateFile?: string;
}

/**
 * Floor of both watchdog windows, the way the counters get a floor of one.
 * Each one feeds a timer directly, so `0` or a negative value armed
 * `setInterval(fn, 0)` and `setTimeout(fn, 0)`, and the idle check
 * (`Date.now() - lastOutputAt > 0`) is true on the very first tick: a healthy
 * job whose process simply had not spoken yet got its process group killed.
 * One second is the smallest window that still says something, because yt-dlp
 * is routinely quiet for a few hundred milliseconds while it resolves a URL or
 * starts an ffmpeg merge, and the idle check itself ticks only every
 * `idleTimeoutMs / 4` (250 ms at this floor).
 */
const WATCHDOG_MIN_TIMEOUT_MS = 1000;

function isActive(job: QueueJob): boolean {
  return job.status === 'queued' || job.status === 'running';
}

/** The subtitle languages a job asks yt-dlp for: the folder's, or the defaults buildYtDlpArgs uses */
function requestedSubLangs(job: QueueJob): readonly string[] {
  return (job.options ?? DEFAULT_DOWNLOAD_OPTIONS).subLangs;
}

/**
 * Whether a job asks yt-dlp for human subtitle tracks. A folder's
 * `--no-write-subs` turns them off, and yt-dlp then writes machine captions
 * under the name of a human track.
 */
function requestsHumanSubtitles(job: QueueJob): boolean {
  return !(job.options?.extraArgs ?? []).includes('--no-write-subs');
}

/**
 * The deduplication key of a video in a folder. A path cannot contain the NUL
 * byte (`\u0000`), so no two folder and video pairs collide.
 */
function videoKey(folderPath: string, videoId: string): string {
  return `${folderPath}\u0000${videoId}`;
}

/**
 * The slots in use: how many places under each concurrency limit the jobs
 * take up, counted once per scheduling pass (pumpPass)
 */
interface Slots {
  downloads: number;
  /** Updates and repairs, which share one limit */
  metadata: number;
  /** Folders with a download that runs or still has its yt-dlp process: only downloads append to archive.txt */
  busyFolders: Set<string>;
}

/**
 * The job without its log tail: what the queue list endpoints send. The log
 * stays behind GET /api/folder/queue/:jobId, because the list is polled and on
 * a real instance the logs were the megabytes it carried.
 */
export function toListJob(job: QueueJob): QueueListJob {
  const { log, logLineCount, ...rest } = job;
  void log;
  void logLineCount;
  return rest;
}

/** `[download] Destination: <file>` — the file yt-dlp announces it is writing */
const DESTINATION_LINE = /^\[download\] Destination: (.+)$/;

/** The file a destination line points at, or undefined when it is not in the job's folder */
function destinationFileName(line: string): string | undefined {
  const match = DESTINATION_LINE.exec(line.trim());
  if (!match) {
    return undefined;
  }
  const name = path.basename(match[1] ?? '');
  // Only names written into the job's own folder are swept later
  return name.length === 0 || name.startsWith('.') ? undefined : name;
}

export class DownloadQueue extends EventEmitter {
  private readonly jobs = new Map<string, QueueJob>();
  private readonly processes = new Map<string, SpawnedProcess>();
  /** Tail of the afterJob chain per folder; absent when no hook is pending */
  private readonly folderHooks = new Map<string, Promise<void>>();
  private readonly maxConcurrent: number;
  private readonly maxConcurrentUpdates: number;
  private readonly logTail: number;
  private readonly retainFinishedMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxJobDurationMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly afterJob: (job: QueueJob) => Promise<void>;
  private readonly ytDlpPath: string;
  private readonly stateFile: string | undefined;
  /** Spawns already used by a job (cleared when it finishes) */
  private readonly attempts = new Map<string, number>();
  /** Pending retry timers, keyed by job id (cleared on cancel) */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  /** Watchdog timers per running job (idle + wall-clock checks) */
  private readonly watchdogs = new Map<string, { interval: NodeJS.Timeout; maxTimer: NodeJS.Timeout }>();
  /** Last time a running job produced output (watchdog input) */
  private readonly lastOutputAt = new Map<string, number>();
  /** Jobs killed by the watchdog (retried as transient failures) */
  private readonly hungJobs = new Map<string, true>();
  /** Jobs whose staged files could not be merged into the channel folder, with the reason the job fails with */
  private readonly commitFailures = new Map<string, string>();
  /** Jobs a shutdown cancelled, which the state file keeps for the next boot */
  private readonly interruptedByShutdown = new Set<string>();
  /** Files a job announced with `[download] Destination:` (partial-sweep input) */
  private readonly jobFiles = new Map<string, Set<string>>();
  /** Chunk tail a job has not terminated with a newline yet (destination lines can be split) */
  private readonly logRemainder = new Map<string, string>();
  /** While paused, queued jobs wait; running ones finish (cancel still works) */
  private paused = false;
  /** A scheduling pass (pumpPass) is running; a pump() call made meanwhile runs as the next pass */
  private pumping = false;
  /** pump() was called while a pass ran */
  private pumpRequested = false;
  /** Set by stopForShutdown: the state file keeps the last snapshot taken before it */
  private shuttingDown = false;

  constructor(options: DownloadQueueOptions = {}) {
    super();
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxConcurrentUpdates = Math.max(1, options.maxConcurrentUpdates ?? 2);
    this.logTail = options.logTail ?? 40;
    this.retainFinishedMs = options.retainFinishedMs ?? 60 * 60 * 1000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.retryDelayMs = options.retryDelayMs ?? 30_000;
    this.idleTimeoutMs = Math.max(WATCHDOG_MIN_TIMEOUT_MS, options.idleTimeoutMs ?? 10 * 60 * 1000);
    this.maxJobDurationMs = Math.max(WATCHDOG_MIN_TIMEOUT_MS, options.maxJobDurationMs ?? 8 * 60 * 60 * 1000);
    this.spawnFn =
      options.spawnFn ??
      ((command, args, opts) =>
        // The real ChildProcess satisfies SpawnedProcess structurally, but
        // its overloaded EventEmitter typing needs the narrowing cast.
        nodeSpawn(command, args, { cwd: opts.cwd, detached: opts.detached }) as unknown as SpawnedProcess);
    this.afterJob = options.afterJob ?? indexChangedVideos;
    this.ytDlpPath = options.ytDlpPath ?? 'yt-dlp';
    this.stateFile = options.stateFile;
  }

  /**
   * Persist the active jobs and the paused flag, so a reboot can re-enqueue
   * them (archive.txt dedups downloads; updates are idempotent re-scans).
   *
   * The snapshot holds the whole queue, so transitions are coalesced: a burst
   * (a 6,000-job cancelAll, a queue draining, a retry storm) writes once per
   * window instead of once per event, and a snapshot identical to the last one
   * queued is skipped. `whenPersisted()` forces a pending write out for the
   * callers that must not lose a reboot race.
   *
   * Writes are chained: atomic renames race when they run in parallel, and an
   * older snapshot landing last would resurrect stale jobs or a stale paused
   * flag. A failed write must never break the queue or the chain.
   */
  private persistChain: Promise<void> = Promise.resolve();
  /** Pending coalesced write; the snapshot is taken when the timer fires */
  private persistTimer: NodeJS.Timeout | undefined;
  /**
   * Payload of the last snapshot handed to the write chain, so an unchanged
   * one is not written twice. It is set before the write is chained, not
   * after the write finishes: the chain runs in order, so the file ends up
   * holding the last snapshot queued, and that is what a new one must be
   * compared with. Comparing with the last finished write once skipped a
   * cancel: its snapshot matched the file as it was before a write still in
   * progress, so the cancel was never written, and the cancelled job came
   * back after the next restart.
   */
  private lastQueuedText = '';

  private persistState(): void {
    if (!this.stateFile || this.shuttingDown || this.persistTimer !== undefined) {
      return;
    }
    const timer = setTimeout(() => {
      this.persistTimer = undefined;
      // A snapshot taken after the shutdown began would drop the interrupted
      // jobs the state file exists to keep
      if (!this.shuttingDown) {
        this.writeState();
      }
    }, PERSIST_COALESCE_MS);
    timer.unref();
    this.persistTimer = timer;
  }

  /** Take the snapshot now and chain its write behind the writes in flight */
  private writeState(): void {
    const stateFile = this.stateFile;
    if (!stateFile) {
      return;
    }
    const jobs = Array.from(this.jobs.values()).filter(isActive).map(toPersistedJob);
    const text = JSON.stringify({ paused: this.paused, jobs });
    if (text === this.lastQueuedText) {
      return; // a transition the file does not record (a retry, a fresh log line)
    }
    this.lastQueuedText = text;
    this.persistChain = this.persistChain
      .catch(() => undefined)
      .then(() => writeTextAtomic(stateFile, text))
      .catch((error: unknown) => {
        // A snapshot whose write failed must be written again next time,
        // unless a newer one has been queued since (that one carries the
        // current state)
        if (this.lastQueuedText === text) {
          this.lastQueuedText = '';
        }
        logger.warn(`Cannot persist queue state: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /**
   * Resolves when every persist started so far has finished (or failed). A
   * snapshot still waiting out the coalescing window goes out at once: cancel
   * routes wait on this, and a reboot right after the response must not restore
   * jobs the user just dropped.
   */
  whenPersisted(): Promise<void> {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
      if (!this.shuttingDown) {
        this.writeState();
      }
    }
    return this.persistChain;
  }

  /**
   * On process exit, whatever caused it: kill every tracked process group at
   * once. The child processes are detached, so they outlive the server.
   * yt-dlp dies at its next write into the closed pipe, but an ffmpeg merge
   * keeps running. The restored job would then merge the same file next to
   * it and leave a broken mp4 that archive.txt records as done. Synchronous
   * on purpose: an 'exit' listener cannot await anything. When the server
   * itself is killed by SIGKILL or by the out-of-memory (OOM) killer, the
   * cleanup is up to the supervisor (Docker and systemd end the whole process
   * tree).
   */
  killAllProcessesNow(): void {
    for (const child of this.processes.values()) {
      killProcessGroup(child, 'SIGKILL');
    }
  }

  /** Resolve once every process is gone (or the timeout passes) */
  async waitForIdle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.processes.size > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * Add jobs. A job identical (folder + videoId) to one already queued or
   * running is not duplicated — the existing job is returned instead. The
   * dedup spans job types on purpose: an update racing a download of the
   * same video would overwrite the file the download is writing.
   */
  enqueue(requests: EnqueueRequest[]): QueueJob[] {
    // One lookup map for the whole batch: scanning the queue once per request
    // made a bulk enqueue cost the batch size times the queue length
    const active = this.activeJobsByVideo();
    const result: QueueJob[] = [];
    for (const request of requests) {
      const key = videoKey(request.folderPath, request.videoId);
      const existing = active.get(key);
      if (existing && isActive(existing)) {
        result.push(existing);
        continue;
      }
      const job = stripUndefined<QueueJob>({
        id: randomUUID(),
        folderPath: request.folderPath,
        videoId: request.videoId,
        videoUrl: request.videoUrl,
        title: request.title,
        type: request.type,
        baseName: request.baseName,
        options: request.options,
        writeComments: request.writeComments,
        status: 'queued',
        log: [],
        logLineCount: 0,
        createdAt: new Date().toISOString(),
      });
      this.jobs.set(job.id, job);
      active.set(key, job);
      result.push(job);
      this.emitJob(job);
    }
    this.prune();
    this.persistState();
    this.pump();
    return result.map((job) => this.snapshot(job));
  }

  get(id: string): QueueJob | undefined {
    const job = this.jobs.get(id);
    return job ? this.snapshot(job) : undefined;
  }

  list(folderPath?: string): QueueJob[] {
    this.prune();
    const jobs = Array.from(this.jobs.values()).filter((job) => !folderPath || job.folderPath === folderPath);
    return jobs.map((job) => this.snapshot(job));
  }

  /**
   * Counters of the whole queue, the per-folder counters the channel console
   * renders, and the jobs running right now. This is what a poller asks for:
   * the job list can hold thousands of entries, the counters fit in a small
   * answer with no log lines in it.
   */
  summary(): QueueSummary {
    this.prune();
    const counts: Record<JobStatus, number> = { queued: 0, running: 0, done: 0, error: 0, cancelled: 0 };
    const folders: QueueSummary['folders'] = {};
    const running: QueueListJob[] = [];
    for (const job of this.jobs.values()) {
      counts[job.status] += 1;
      let folder = folders[job.folderPath];
      if (folder === undefined) {
        folder = { running: 0, queued: 0, failed: 0 };
        folders[job.folderPath] = folder;
      }
      if (job.status === 'running') {
        folder.running += 1;
        running.push(this.listSnapshot(job));
      } else if (job.status === 'queued') {
        folder.queued += 1;
      } else if (job.status === 'error') {
        folder.failed += 1;
        if (folder.firstError === undefined && job.error !== undefined) {
          folder.firstError = job.error;
        }
      }
    }
    return { counts, folders, running };
  }

  /**
   * The job without its log tail: what a list endpoint sends. The log stays
   * behind GET /api/folder/queue/:jobId, because the list is polled and the
   * logs were the megabytes it carried.
   */
  private listSnapshot(job: QueueJob): QueueListJob {
    return toListJob(job);
  }

  /**
   * Cancel a queued job (removed) or a running job (process killed).
   */
  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || !isActive(job)) {
      return false;
    }
    this.markCancelled(job);
    // Persist right away: a cancelled job must not come back after a reboot,
    // and the 'close' handler of an already-exited process never persists.
    this.persistState();
    // Cancelling frees the folder slot. The 'close' handler pumps too, but it
    // has already run when the job was waiting on its post-job hook.
    this.pump();
    return true;
  }

  /** Mark the job cancelled, drop its pending retry and kill its process */
  private markCancelled(job: QueueJob): void {
    // Stop a pending retry from resurrecting the job
    const timer = this.retryTimers.get(job.id);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(job.id);
    }
    // No live process, so no 'close' handler will ever clean up after this
    // job. That is a job in its retry backoff, one the paused queue put back
    // as queued after its backoff, or one waiting for its post-job hook
    const noCloseHandler = !this.processes.has(job.id);
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    this.attempts.delete(job.id);
    this.emitJob(job);
    // A running job is killed; the 'close' handler then sweeps its partial files
    killProcessGroup(this.processes.get(job.id), 'SIGTERM');
    if (noCloseHandler) {
      // Only a job that announced files has any to sweep: a queued job that
      // never ran has none, and a 6,000-job cancelAll must not list the folder
      // once per job
      if (this.sweepsAfterCancel(job) && this.jobFiles.has(job.id)) {
        void this.sweepPartialDownloads(job);
      } else {
        this.forgetJobOutput(job);
      }
    }
  }

  /**
   * Cancel every active job, or only those of one folder. The batch is
   * persisted and pumped once: a snapshot holds the whole queue and a pump
   * scans it, so doing either per job does not scale to a channel with
   * thousands of queued jobs, and a pump between two cancellations would
   * start a job that the same call cancels next.
   */
  cancelAll(folderPath?: string): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (isActive(job) && (!folderPath || job.folderPath === folderPath)) {
        this.markCancelled(job);
        count += 1;
      }
    }
    if (count > 0) {
      this.persistState();
      this.pump();
    }
    return count;
  }

  /**
   * Server shutdown: stop every job without recording the cancellations, so
   * the state file still lists the interrupted work and the next boot
   * re-enqueues it.
   *
   * The flush has to come first. A snapshot taken after the kill would record
   * the interrupted jobs as cancelled and they would never resume, which is
   * why `shuttingDown` suppresses writes at all. But a flush left pending in
   * the coalescing window is a snapshot that was never taken, so a job
   * enqueued in the last moments before the shutdown would otherwise be lost.
   * Flush while the jobs still read as queued, then suppress, then tear down.
   */
  async stopForShutdown(): Promise<void> {
    await this.whenPersisted();
    this.shuttingDown = true;
    // The jobs the state file keeps for the next boot: their partial files
    // are what that boot resumes from
    for (const job of this.jobs.values()) {
      if (isActive(job)) {
        this.interruptedByShutdown.add(job.id);
      }
    }
    this.cancelAll();
    // The snapshot computed above is already on the chain; awaiting it again
    // hands the caller a promise that settles only once the file holds the
    // interrupted jobs, so a process exit cannot race the last rename.
    await this.whenPersisted();
  }

  /** Cancel everything and forget all jobs (used by tests). */
  clear(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.cancelAll();
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    for (const watchdog of this.watchdogs.values()) {
      clearInterval(watchdog.interval);
      clearTimeout(watchdog.maxTimer);
    }
    this.watchdogs.clear();
    this.lastOutputAt.clear();
    this.hungJobs.clear();
    this.jobFiles.clear();
    this.commitFailures.clear();
    this.interruptedByShutdown.clear();
    this.logRemainder.clear();
    this.attempts.clear();
    this.jobs.clear();
    this.processes.clear();
  }

  /** Remove finished jobs older than the retention window. */
  prune(now: number = Date.now()): void {
    for (const [id, job] of this.jobs) {
      if (isActive(job) || !job.finishedAt) {
        continue;
      }
      if (now - new Date(job.finishedAt).getTime() > this.retainFinishedMs) {
        this.jobs.delete(id);
      }
    }
  }

  /** The first active job of every folder + video, in queue order */
  private activeJobsByVideo(): Map<string, QueueJob> {
    const active = new Map<string, QueueJob>();
    for (const job of this.jobs.values()) {
      const key = videoKey(job.folderPath, job.videoId);
      if (isActive(job) && !active.has(key)) {
        active.set(key, job);
      }
    }
    return active;
  }

  /**
   * Whether a job takes up a slot (a place under its concurrency limit) now.
   * A download holds one while it has a yt-dlp process, whatever its status:
   * a cancelled job keeps it until the process really closes, because a
   * yt-dlp that got SIGTERM may still be merging or appending to archive.txt.
   * A metadata job (an update or a repair) holds one while it runs.
   */
  private holdsSlot(job: QueueJob): boolean {
    if (job.type === 'download') {
      return job.status === 'running' || this.processes.has(job.id);
    }
    return job.status === 'running';
  }

  /** The slots in use, in one pass over the queue */
  private countSlots(): Slots {
    const slots: Slots = { downloads: 0, metadata: 0, busyFolders: new Set<string>() };
    for (const job of this.jobs.values()) {
      if (this.holdsSlot(job)) {
        this.take(job, slots);
      }
    }
    return slots;
  }

  /**
   * Whether a queued job fits in the slots left. Downloads and metadata jobs
   * are counted against separate limits; only downloads are exclusive within
   * a folder, because only they append to the folder's archive.txt.
   *
   * A repair shares the update limit: both run `--skip-download`, both write
   * under an existing stem, and neither ends up with two processes in one
   * folder.
   */
  private fits(job: QueueJob, slots: Slots): boolean {
    if (job.type === 'update' || job.type === 'repair') {
      return slots.metadata < this.maxConcurrentUpdates;
    }
    return slots.downloads < this.maxConcurrent && !slots.busyFolders.has(job.folderPath);
  }

  /** Count a job that holds a slot into the counts */
  private take(job: QueueJob, slots: Slots): void {
    if (job.type === 'download') {
      slots.downloads += 1;
      slots.busyFolders.add(job.folderPath);
    } else {
      slots.metadata += 1;
    }
  }

  /**
   * Start every queued job that may run, oldest first; a blocked job does not
   * hold up the ones behind it. One run of pump() counts the slots once and
   * walks the queue once, so each job state change costs time linear in the
   * queue length rather than quadratic, and the run stops early once both
   * limits are full.
   *
   * A pump() call made while a run is going waits and becomes the next run,
   * instead of running inside the current one. start() can refuse a job
   * synchronously and finish it, and finishing a job calls pump(). Nested
   * inside the current run, that call would start jobs the outer run never
   * counted, and the outer run would then go over both limits.
   */
  private pump(): void {
    if (this.pumping) {
      this.pumpRequested = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpRequested = false;
        this.pumpPass();
      } while (this.pumpRequested);
    } finally {
      this.pumping = false;
    }
  }

  private pumpPass(): void {
    if (this.paused) {
      return;
    }
    const slots = this.countSlots();
    for (const job of this.jobs.values()) {
      if (slots.downloads >= this.maxConcurrent && slots.metadata >= this.maxConcurrentUpdates) {
        return;
      }
      if (job.status === 'queued' && this.fits(job, slots)) {
        this.start(job);
        // A job start() refused is already finished and holds nothing
        if (this.holdsSlot(job)) {
          this.take(job, slots);
        }
      }
    }
  }

  /** Pause/resume: running jobs finish, queued ones wait while paused */
  setPaused(paused: boolean): void {
    if (this.paused === paused) {
      return;
    }
    this.paused = paused;
    this.persistState();
    if (!paused) {
      this.pump();
    }
  }

  /** Whether queued jobs wait for a resume (running ones always finish) */
  isPaused(): boolean {
    return this.paused;
  }

  /** Forget finished (done/error/cancelled) jobs; returns how many were dropped */
  clearFinished(): number {
    let cleared = 0;
    for (const [id, job] of this.jobs) {
      if (!isActive(job)) {
        this.jobs.delete(id);
        cleared += 1;
      }
    }
    return cleared;
  }

  private start(job: QueueJob): void {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    job.progress = 0;
    this.emitJob(job);

    let child: SpawnedProcess;
    try {
      // detached: the child leads its own process group, so a hang can be
      // killed together with ffmpeg instead of leaving an orphan merge.
      child = this.spawnFn(this.ytDlpPath, buildYtDlpArgs(job), { cwd: job.folderPath, detached: true });
    } catch (error) {
      this.finish(job, 'error', error instanceof Error ? error.message : String(error), null);
      return;
    }
    this.processes.set(job.id, child);
    this.attempts.set(job.id, (this.attempts.get(job.id) ?? 0) + 1);
    this.lastOutputAt.set(job.id, Date.now());
    this.armWatchdog(job);

    const onData = (chunk: Buffer | string) => this.appendLog(job, chunk.toString());
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    child.on('error', (error) => {
      this.appendLog(job, `spawn error: ${error.message}`);
      if (job.status === 'running') {
        // A spawn error is permanent (yt-dlp missing, bad args) — no retry
        this.finish(job, 'error', error.message, null);
      }
    });

    child.on('close', (code) => {
      void this.onJobClose(job, code);
    });
  }

  /**
   * Remove the temporary files of a cancelled job. The names come from the
   * `[download] Destination:` lines yt-dlp printed, so the sweep touches only
   * this job's half-written files and never the ones another job started.
   * A job killed before it printed any destination has nothing to sweep.
   */
  private async sweepPartialDownloads(job: QueueJob): Promise<void> {
    const destinations = Array.from(this.jobFiles.get(job.id) ?? []);
    this.forgetJobOutput(job);
    try {
      await removePartialDownloads(job.folderPath, destinations);
    } catch (error) {
      logger.warn(`downloadQueue: could not sweep the partial files of job ${job.id}: ${describeError(error)}`);
    }
  }

  /** Drop what the queue kept of a job's output: the files it announced, its partial log line */
  private forgetJobOutput(job: QueueJob): void {
    this.jobFiles.delete(job.id);
    this.logRemainder.delete(job.id);
  }

  /**
   * Whether a cancelled job's partial files are deleted. Only a download
   * leaves any. A job the shutdown interrupted keeps them, because the state
   * file still lists it and the next boot resumes the download with `-c`
   * (continue) from those same files. A job the user cancelled is gone from
   * the state file, so its files are deleted even when its process happens to
   * exit during the shutdown.
   */
  private sweepsAfterCancel(job: QueueJob): boolean {
    return job.type === 'download' && !this.interruptedByShutdown.has(job.id);
  }

  /**
   * Watchdog against hung yt-dlp processes: no output for `idleTimeoutMs`
   * (a dead network path, a D-state I/O on an unplugged disk, a stuck ffmpeg
   * merge) or a wall-clock overrun past `maxJobDurationMs` kills the whole
   * process group. Without it a stall holds the folder's download slot and
   * the global slot forever — SIGTERM alone cannot kill D-state processes.
   */
  private armWatchdog(job: QueueJob): void {
    const interval = setInterval(
      () => {
        if (job.status !== 'running') {
          return;
        }
        const lastOutput = this.lastOutputAt.get(job.id) ?? Date.now();
        if (Date.now() - lastOutput > this.idleTimeoutMs) {
          this.killHungJob(
            job,
            `No output for ${Math.round(this.idleTimeoutMs / 1000)}s — killing the hung yt-dlp process`,
          );
        }
      },
      Math.min(Math.floor(this.idleTimeoutMs / 4), 60_000),
    );
    interval.unref();
    const maxTimer = setTimeout(() => {
      if (job.status === 'running') {
        this.killHungJob(
          job,
          `Job exceeded the ${Math.round(this.maxJobDurationMs / 60_000)}min limit — killing yt-dlp`,
        );
      }
    }, this.maxJobDurationMs);
    maxTimer.unref();
    this.watchdogs.set(job.id, { interval, maxTimer });
  }

  /** SIGTERM the process group of a hung job, escalating to SIGKILL */
  private killHungJob(job: QueueJob, reason: string): void {
    this.appendLog(job, reason);
    this.hungJobs.set(job.id, true);
    const child = this.processes.get(job.id);
    killProcessGroup(child, 'SIGTERM');
    setTimeout(() => {
      // Only if the same process is still around (the close handler has not run)
      if (this.processes.get(job.id) === child) {
        killProcessGroup(child, 'SIGKILL');
      }
    }, 5_000).unref();
  }

  private disarmWatchdog(jobId: string): void {
    const watchdog = this.watchdogs.get(jobId);
    if (watchdog) {
      clearInterval(watchdog.interval);
      clearTimeout(watchdog.maxTimer);
      this.watchdogs.delete(jobId);
    }
    this.lastOutputAt.delete(jobId);
  }

  /**
   * Handle the process `close` of a job: success runs the post-job hook,
   * permanent failures fail right away, everything else is retried.
   */
  private async onJobClose(job: QueueJob, code: number | null): Promise<void> {
    this.processes.delete(job.id);
    this.disarmWatchdog(job.id);
    const hung = this.hungJobs.has(job.id);
    this.hungJobs.delete(job.id);
    if (job.status !== 'running') {
      await this.closeStoppedJob(job);
      return;
    }
    if (hung) {
      // The watchdog killed a stalled process: retry like any transient
      // failure (yt-dlp resumes partial files with -c), bounded by attempts.
      this.appendLog(job, 'yt-dlp process was killed by the watchdog');
      if (usesStaging(job)) {
        await this.discardStaging(job);
      }
      this.retryUnlessStopped(job, code);
      return;
    }
    // A video that can never succeed (members-only, private, removed, a full
    // disk, geo-block, bot wall, age gate) skips the retry backoff entirely:
    // waiting would only waste time. yt-dlp reports those as ERROR: lines and
    // exits 1 (-i only lets it move on to the next URL), so on exit 0 the check
    // finds nothing, which is right: a notice is not a failure.
    const permanent = detectPermanentFailure(job.log);
    if (permanent) {
      this.appendLog(job, permanent.description);
      if (usesStaging(job)) {
        await this.discardStaging(job);
      }
      if (job.status === 'running') {
        this.finish(job, 'error', permanent.code, code);
      }
      return;
    }
    if (code === 0) {
      this.completeRun(job, code);
      return;
    }
    if (usesStaging(job) && (await this.commentsCutShort(job))) {
      // A retry would fetch the comments from page 1 again and stop at the
      // same refused page, so the run would never complete. The merge keeps
      // the union of the archived and the fresh comments by comment id, so
      // the comments that did arrive are safe to merge.
      this.appendLog(job, 'YouTube refused a later comment page: merging the comments that arrived, without a retry');
      this.completeRun(job, code);
      return;
    }
    if (usesStaging(job)) {
      await this.discardStaging(job);
    }
    this.retryUnlessStopped(job, code);
  }

  /**
   * The process of a job that was already cancelled or failed has exited. A
   * cancelled download was killed mid-write: sweep the temporary files yt-dlp
   * left for THIS job, and only then let the next job in the folder start (the
   * sweep must never run next to a download writing its own partial file). A
   * run in a staging directory leaves the files in the channel folder as they
   * were; only its staging directory is removed.
   */
  private async closeStoppedJob(job: QueueJob): Promise<void> {
    if (job.status === 'cancelled' && this.sweepsAfterCancel(job)) {
      await this.sweepPartialDownloads(job);
    }
    this.forgetJobOutput(job);
    if (usesStaging(job)) {
      await this.discardStaging(job);
    }
    this.pump();
  }

  /** Hand a run that ended well to the post-job hook, then finish the job */
  private completeRun(job: QueueJob, code: number | null): void {
    job.progress = 100;
    void this.runAfterJob(job).then(() => {
      const failure = this.commitFailures.get(job.id);
      this.commitFailures.delete(job.id);
      // A cancel during the hook already recorded the job as cancelled;
      // overwriting it with 'done' would hide the user's action.
      if (job.status !== 'running') {
        return;
      }
      if (failure === undefined) {
        this.finish(job, 'done', undefined, code);
      } else {
        this.finish(job, 'error', failure, code);
      }
    });
  }

  /** Retry, unless the job was cancelled while the run's leftovers were being removed */
  private retryUnlessStopped(job: QueueJob, code: number | null): void {
    if (job.status === 'running') {
      this.retryOrFail(job, code);
    }
  }

  /** Whether a staged run that exited non-zero is a comment extraction YouTube cut short */
  private async commentsCutShort(job: QueueJob): Promise<boolean> {
    if (!usesStaging(job) || job.baseName === undefined) {
      return false;
    }
    return stagedCommentsInterrupted(job.folderPath, job.id, job.baseName);
  }

  /** The ids of every job still queued or running, whose staging directories must stay */
  private activeJobIds(): Set<string> {
    const ids = new Set<string>();
    for (const job of this.jobs.values()) {
      if (isActive(job)) {
        ids.add(job.id);
      }
    }
    return ids;
  }

  /**
   * Remove a staged run's directory, and the leftover staging directories of
   * runs this process no longer knows. Callers check `usesStaging` first, and
   * call this only once the job's process is gone: removing a directory that
   * yt-dlp still writes into would leave one that yt-dlp re-creates and
   * nobody removes. The `usesStaging` check sits at the call sites because
   * the 'close' path has to stay synchronous for jobs that write straight
   * into the channel folder: any await yields to the event loop, and the
   * state snapshot of a burst of failing downloads relies on each job
   * finishing in the same tick as its 'close' event.
   */
  private async discardStaging(job: QueueJob): Promise<void> {
    await removeStaging(job.folderPath, job.id, this.activeJobIds()).catch((error: unknown) => {
      logger.warn(`downloadQueue: could not remove the staging directory of job ${job.id}: ${describeError(error)}`);
    });
  }

  /**
   * Move a staged run's files into the channel folder (refreshStaging.ts has
   * the rules). A commit that fails turns the job into an error with the
   * reason; the index refresh still runs for whatever files were moved.
   */
  private async commitStaging(job: QueueJob): Promise<void> {
    try {
      if (job.baseName === undefined) {
        return;
      }
      const report = await commitStagedRefresh({
        folderPath: job.folderPath,
        jobId: job.id,
        stem: job.baseName,
        videoId: job.videoId,
        requestsHumanSubtitles: requestsHumanSubtitles(job),
        subLangs: requestedSubLangs(job),
      });
      for (const note of report.notes) {
        this.appendLog(job, note);
      }
    } catch (error) {
      const reason = `could not apply the refreshed files: ${describeError(error)}`;
      this.appendLog(job, reason);
      this.commitFailures.set(job.id, reason);
    } finally {
      await this.discardStaging(job);
    }
  }

  /**
   * Turn the original-language captions of a run that wrote into the channel
   * folder (a download, a sidecar repair) into its plain subtitle files
   * (originalSubtitles.ts). A step that fails is logged and the job goes on:
   * it never turns a finished run into a failed job.
   */
  private async adoptOriginalSubtitles(job: QueueJob): Promise<void> {
    try {
      const lines = await adoptOriginalSubtitlesInPlace({
        type: job.type,
        folderPath: job.folderPath,
        videoId: job.videoId,
        baseName: job.baseName,
        subLangs: requestedSubLangs(job),
        requestsHumanSubtitles: requestsHumanSubtitles(job),
        // Read before finish() forgets them: which -orig files this run wrote
        writtenFiles: [...(this.jobFiles.get(job.id) ?? [])],
      });
      for (const line of lines) {
        this.appendLog(job, line);
      }
    } catch (error) {
      logger.warn(
        `downloadQueue: could not put the original-language captions of job ${job.id} in place: ${describeError(error)}`,
      );
    }
  }

  /**
   * What runs after a run that ended well: a staged run is committed first
   * (unless the job was cancelled while it waited for its turn, in which case
   * none of its files reach the channel folder), a run in place gets its
   * original-language captions turned into the plain subtitle files, then the
   * post-job hook. A job counts as running until this returns, so the lines it
   * logs still reach the browser extension.
   */
  private async afterRun(job: QueueJob): Promise<void> {
    if (usesStaging(job)) {
      if (job.status !== 'running') {
        await this.discardStaging(job);
        return;
      }
      await this.commitStaging(job);
    } else {
      await this.adoptOriginalSubtitles(job);
    }
    await this.afterJob(job);
  }

  /** Retry a failed yt-dlp run with jittered backoff, or fail when attempts run out */
  private retryOrFail(job: QueueJob, code: number | null): void {
    // YouTube throttles (429) and transient network failures are common:
    // retry a few times with a jittered exponential backoff before declaring
    // the job failed. Full jitter keeps synchronized retry storms from
    // hammering YouTube in lockstep.
    const attempts = this.attempts.get(job.id) ?? 1;
    if (attempts >= this.maxAttempts) {
      this.finish(job, 'error', `yt-dlp exited with code ${code} after ${attempts} attempts`, code);
      return;
    }
    const exponent = Math.min(attempts, 5);
    const cap = this.retryDelayMs * 2 ** exponent;
    const delay = Math.floor(Math.random() * cap);
    job.progress = 0;
    this.appendLog(
      job,
      `yt-dlp exited with code ${code} — retrying in ${Math.round(delay / 1000)}s (attempt ${attempts}/${this.maxAttempts})`,
    );
    const timer = setTimeout(() => {
      this.retryTimers.delete(job.id);
      if (job.status !== 'running') {
        this.pump();
        return;
      }
      if (this.paused) {
        // Pausing during the backoff must not start a new yt-dlp run: hand the
        // job back to the queue so the normal resume path picks it up.
        job.status = 'queued';
        this.emitJob(job);
        this.persistState();
        return;
      }
      this.start(job);
    }, delay);
    this.retryTimers.set(job.id, timer);
    this.pump();
  }

  /**
   * Runs the post-job hook after every hook already pending for the same
   * folder. The hook rewrites the folder's index file, and two rewrites at
   * once would lose each other's changes. Never rejects: a failed hook is
   * logged and does not hold up the hooks queued behind it.
   */
  private runAfterJob(job: QueueJob): Promise<void> {
    const previous = this.folderHooks.get(job.folderPath) ?? Promise.resolve();
    const current = previous
      .then(() => this.afterRun(job))
      .catch((error: unknown) => {
        logger.error(`downloadQueue: afterJob failed for ${job.videoId}:`, error);
      })
      .finally(() => {
        if (this.folderHooks.get(job.folderPath) === current) {
          this.folderHooks.delete(job.folderPath);
        }
      });
    this.folderHooks.set(job.folderPath, current);
    return current;
  }

  private finish(job: QueueJob, status: JobStatus, error: string | undefined, code: number | null) {
    job.status = status;
    if (error === undefined) {
      delete job.error;
    } else {
      job.error = error;
    }
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
    if (status === 'error') {
      // The finished list keeps a job for an hour and a restart drops it: the
      // server log is where an overnight batch's failures can still be read
      const lastError = [...job.log].reverse().find((line) => line.startsWith('ERROR:'));
      logger.warn(
        `Job ${job.id} (${job.type} ${job.videoId} in ${job.folderPath}) failed: ${error ?? 'unknown'}` +
          (lastError === undefined ? '' : `; ${lastError}`),
      );
    }
    this.attempts.delete(job.id);
    this.jobFiles.delete(job.id);
    this.logRemainder.delete(job.id);
    this.emitJob(job);
    this.persistState();
    this.syncUnavailableRecord(job, status);
    this.pump();
  }

  /**
   * Keep the folder's record of videos that cannot arrive in step with this
   * job's outcome: a video-level failure is remembered, and a download that
   * finally succeeded forgets what an earlier attempt recorded.
   *
   * Fire and forget. The record spares the next enqueue a doomed yt-dlp run,
   * and a disk that refuses the write must not turn a job that has already
   * finished into an unhandled rejection; both writers log their own failures.
   * `recordUnavailable` drops the codes that describe the machine rather than
   * the video, which is why the whole `job.error` can be handed over.
   */
  private syncUnavailableRecord(job: QueueJob, status: JobStatus): void {
    if (status === 'done') {
      void clearUnavailable(job.folderPath, [job.videoId]);
      return;
    }
    if (status === 'error' && job.error !== undefined) {
      void recordUnavailable(job.folderPath, [job.videoId], job.error);
    }
  }

  private appendLog(job: QueueJob, text: string): void {
    this.lastOutputAt.set(job.id, Date.now());
    this.recordJobFiles(job, text);
    const lines = text.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      return;
    }
    let progressChanged = false;
    for (const line of lines) {
      const progress = extractYtDlpProgress(line);
      if (progress !== undefined) {
        job.progress = progress;
        progressChanged = true;
      }
    }
    // Progress lines exist only for the parser; storing them would flood
    // the log tail, the queue payload and the SSE stream with noise the
    // client has to mask again.
    const visible = lines.filter((line) => !isYtDlpProgressLine(line));
    job.log.push(...visible);
    job.logLineCount += visible.length;
    if (job.log.length > this.logTail) {
      job.log.splice(0, job.log.length - this.logTail);
    }
    this.emitJob(job);
    if (progressChanged) {
      // SSE consumers need the tick even though the line was not stored.
      this.emit('progress', this.snapshot(job));
    }
  }

  private emitJob(job: QueueJob): void {
    this.emit('job', this.snapshot(job));
  }

  /**
   * Remember the files a job announces it is writing. The partial-file sweep
   * after a cancel needs those names; the job log keeps only a bounded tail,
   * so a destination line can be long gone by the time the job is killed.
   * Data arrives in chunks that may split a line, hence the carried remainder.
   */
  private recordJobFiles(job: QueueJob, text: string): void {
    const pending = `${this.logRemainder.get(job.id) ?? ''}${text}`;
    const segments = pending.split(/\r\n|\r|\n/);
    const rest = segments.pop() ?? '';
    this.logRemainder.set(job.id, rest);
    for (const segment of [...segments, rest]) {
      const name = destinationFileName(segment);
      if (name === undefined) {
        continue;
      }
      const files = this.jobFiles.get(job.id);
      if (files === undefined) {
        this.jobFiles.set(job.id, new Set([name]));
      } else {
        files.add(name);
      }
    }
  }

  private snapshot(job: QueueJob): QueueJob {
    return { ...job, log: [...job.log] };
  }
}

/** A positive integer from the environment, or the fallback for anything else */
export function readConcurrency(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The yt-dlp binary the queue spawns: overridable per process (deep
 * integration tests point it at the fake binary), defaulting to PATH. Read
 * once, when this module loads, and resolved the way runYtDlp resolves it, so
 * a relative value names the same binary in every channel folder a job starts
 * in as in the boot check.
 */
export const YTDLP_PATH = resolveYtDlpCommand();

/** Application-wide queue instance */
export const downloadQueue = new DownloadQueue({
  maxConcurrent: readConcurrency(process.env.DOWNLOAD_CONCURRENCY, 2),
  maxConcurrentUpdates: readConcurrency(process.env.UPDATE_CONCURRENCY, 2),
  maxAttempts: readConcurrency(process.env.DOWNLOAD_MAX_ATTEMPTS, 3),
  stateFile: QUEUE_STATE_FILE,
  ytDlpPath: YTDLP_PATH,
});

/**
 * Re-enqueue the jobs persisted by a previous run (reboot recovery). Jobs
 * come back as `queued` — the download archive dedups anything that finished
 * in the meantime and updates are idempotent re-scans. Returns how many jobs
 * were restored, or 0 when there is no state file.
 *
 * First it sweeps the staging directories of `libraryFolders` and of the
 * restored jobs' folders: a staged run the previous process left behind
 * belongs to nobody, and no job runs yet to own one.
 */
export async function restoreQueueState(
  queue: DownloadQueue = downloadQueue,
  stateFile: string = QUEUE_STATE_FILE,
  libraryFolders: readonly string[] = [],
): Promise<number> {
  const requests = await readPersistedRequests(queue, stateFile);
  // Before any job runs: a staged run the previous process left behind
  // belongs to nobody (a restored job gets a new id and stages afresh)
  await sweepStagingDirs([...new Set([...libraryFolders, ...requests.map((request) => request.folderPath)])]);
  if (requests.length > 0) {
    queue.enqueue(requests);
  }
  return requests.length;
}

/** The jobs a previous run persisted, and its paused flag applied to the queue */
async function readPersistedRequests(queue: DownloadQueue, stateFile: string): Promise<EnqueueRequest[]> {
  let raw: string;
  try {
    raw = await fs.readFile(stateFile, 'utf-8');
  } catch {
    return [];
  }
  try {
    const state = JSON.parse(raw) as { paused?: unknown; jobs?: unknown };
    if (state.paused === true) {
      queue.setPaused(true);
    }
    return Array.isArray(state.jobs)
      ? state.jobs.map(toEnqueueRequest).filter((request): request is EnqueueRequest => request !== null)
      : [];
  } catch (error) {
    logger.warn(`Cannot restore queue state: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}
