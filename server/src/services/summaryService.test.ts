import * as fs from 'node:fs/promises';
import OpenAI from 'openai';
import type { Mocked, MockedClass } from 'vitest';
import { metricsRegistry } from '../metrics';
import { at } from '../test-utils';
import { logger } from '../utils/logger';
import {
  activeGenerationCount,
  canGenerateSummary,
  estimateTokenCount,
  extractTextFromVttSubtitles,
  generateSummary,
  isRateLimitError,
  pendingSummaryCount,
  readCachedSummary,
  resetInFlightSummaries,
  resetSummarySemaphore,
  SummaryUnavailableError,
  summaryInputDigest,
  truncateTextToTokenLimit,
} from './summaryService';

vi.mock('node:fs/promises');
vi.mock('openai');

const mockedFs = fs as Mocked<typeof fs>;
const MockedOpenAI = OpenAI as MockedClass<typeof OpenAI>;

const INPUT = {
  folderPath: '/test/videos',
  baseName: '20231201_TestVideo',
  subtitlePath: '20231201_TestVideo.vtt',
};

const SUMMARY_PATH = '/test/videos/20231201_TestVideo.summary.txt';
const TRUNCATED_MARKER_PATH = '/test/videos/20231201_TestVideo.summary.truncated';
const SUBTITLE_PATH = '/test/videos/20231201_TestVideo.vtt';
const DIGEST_PATH = '/test/videos/20231201_TestVideo.summary.sha256';

const VTT = `WEBVTT

00:00:01.000 --> 00:00:04.000
This is a test subtitle

00:00:05.000 --> 00:00:08.000
And another one`;

/**
 * The SHA-256 digest of the `VTT` fixture's text as the extractor returns
 * it: 'This is a test subtitle And another one'
 */
const VTT_DIGEST = '437f97306cfa1537d7fa17b8fb0f1f5d5725ff4603382981798fd109b3ef7085';

const mockOpenAIInstance = {
  chat: {
    completions: {
      create: vi.fn(),
    },
  },
};

/**
 * Provider variables this suite owns. process.env outlives a test file inside
 * a vitest worker, and the deep server integration is a neighbour, so every case
 * starts from a clean slate and the originals go back in afterAll.
 */
const PROVIDER_ENV_VARS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'DEEPSEEK_BASE_URL',
  'SUMMARY_PROVIDER',
] as const;

const originalProviderEnv = new Map(PROVIDER_ENV_VARS.map((name) => [name, process.env[name]]));

function clearProviderEnv(): void {
  for (const name of PROVIDER_ENV_VARS) {
    delete process.env[name];
  }
}

afterAll(() => {
  for (const [name, value] of originalProviderEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

function mockCompletion(summary: string, finishReason = 'stop') {
  return {
    model: 'gpt-4o',
    choices: [{ message: { content: summary }, finish_reason: finishReason }],
  };
}

/** The wait a rate-limited provider asks for. The service's fallback is 5 s, so 1 s tells the two apart. */
const RETRY_AFTER_SECONDS = 1;
const RETRY_AFTER_MS = RETRY_AFTER_SECONDS * 1000;

/**
 * A 429 shaped the way the openai client package throws it: the package hands
 * its errors the fetch Response's Headers object, not a plain record of header
 * names.
 */
function rateLimitError(): Error {
  return Object.assign(new Error('Rate limit exceeded'), {
    status: 429,
    headers: new Headers({ 'retry-after': String(RETRY_AFTER_SECONDS) }),
  });
}

/**
 * The value of one series of a summary counter, 0 before its first increment.
 * The counters live in the module and add up across this file, so a test reads
 * the series before its call and compares the difference.
 */
async function seriesValue(name: string, labels: Readonly<Record<string, string>>): Promise<number> {
  const values = (await metricsRegistry.getSingleMetric(name)?.get())?.values ?? [];
  const keys = Object.keys(labels);
  const series = values.find(
    (entry) =>
      Object.keys(entry.labels).length === keys.length && keys.every((key) => entry.labels[key] === labels[key]),
  );
  return series?.value ?? 0;
}

/** The file handle handed out by the fs.open mock (writeTextAtomic) */
const mockFileHandle = {
  writeFile: vi.fn<(content: string, encoding: BufferEncoding) => Promise<void>>(),
  sync: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
};

/** fs.readFile answers by path, and a path not listed rejects as a missing file */
function mockFiles(files: Readonly<Record<string, string>>): void {
  mockedFs.readFile.mockImplementation(async (target) => {
    const content = files[String(target)];
    if (content === undefined) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(target)}'`), { code: 'ENOENT' });
    }
    return content;
  });
}

/** Nothing on disk changed: no file opened for a write, moved, removed or touched */
function expectNoWrites(): void {
  const writes = [mockedFs.open, mockedFs.rename, mockedFs.rm, mockedFs.unlink, mockedFs.utimes, mockedFs.writeFile];
  for (const write of writes) {
    expect(write).not.toHaveBeenCalled();
  }
}

/** The removals and renames into place of one run, in call order, by target path */
function writeLog(): string[] {
  const steps = [
    ...mockedFs.rm.mock.calls.map(([target], index) => ({
      order: at(mockedFs.rm.mock.invocationCallOrder, index),
      step: `rm ${String(target)}`,
    })),
    ...mockedFs.rename.mock.calls.map(([, target], index) => ({
      order: at(mockedFs.rename.mock.invocationCallOrder, index),
      step: `rename ${String(target)}`,
    })),
  ];
  return steps.sort((a, b) => a.order - b.order).map(({ step }) => step);
}

describe('extractTextFromVttSubtitles', () => {
  it('keeps only the spoken text', () => {
    expect(extractTextFromVttSubtitles(VTT)).toBe('This is a test subtitle And another one');
  });

  it('skips cue identifiers and metadata', () => {
    const vtt = `WEBVTT

1
00:00:01.000 --> 00:00:04.000
First line

2
00:00:05.000 --> 00:00:08.000
Second line`;
    expect(extractTextFromVttSubtitles(vtt)).toBe('First line Second line');
  });

  it('skips NOTE and STYLE blocks entirely', () => {
    const vtt = `WEBVTT

STYLE
::cue { color: red }

00:00:01.000 --> 00:00:04.000
Real text

NOTE this comment
is two lines long

00:00:05.000 --> 00:00:08.000
More text`;
    expect(extractTextFromVttSubtitles(vtt)).toBe('Real text More text');
  });

  it('replaces inline <c> timing tags with spaces', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Hello<c> there</c> friend`;
    expect(extractTextFromVttSubtitles(vtt)).toBe('Hello there friend');
  });

  it('handles a real yt-dlp VTT with header lines and inline timing tags', async () => {
    const realFs = (await vi.importActual<typeof import('fs/promises')>('fs/promises')) as typeof import('fs/promises');
    const vtt = await realFs.readFile(`${__dirname}/../test/fixtures/ytdlp-real.vtt`, 'utf-8');

    const text = extractTextFromVttSubtitles(vtt);

    expect(text).not.toContain('Kind:');
    expect(text).not.toContain('Language:');
    expect(text).not.toMatch(/<\d/);
    expect(text).not.toContain('-->');
    expect(text).toContain("well here's the project in a little more");
    expect(text).toContain('closer to finished form');
    expect(text).toContain('breadboard');
  });

  it('keeps each line of a rolling auto-caption once', async () => {
    // YouTube's automatic captions roll: a cue shows the previous line above
    // the one being typed, and a 10 ms cue then holds the finished line alone,
    // so each line said came out two or three times in a row
    const realFs = (await vi.importActual<typeof import('fs/promises')>('fs/promises')) as typeof import('fs/promises');
    const vtt = await realFs.readFile(`${__dirname}/../test/fixtures/ytdlp-real.vtt`, 'utf-8');

    expect(extractTextFromVttSubtitles(vtt)).toBe(
      "well here's the project in a little more closer to finished form it is off the breadboard",
    );
  });

  it('keeps a line said again after another one', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
No.

00:00:02.000 --> 00:00:03.000
Yes.

00:00:03.000 --> 00:00:04.000
No.`;
    expect(extractTextFromVttSubtitles(vtt)).toBe('No. Yes. No.');
  });
});

describe('summaryInputDigest', () => {
  it('pins the digest of the real yt-dlp fixture text', async () => {
    // Every stored summary is matched against this digest of its subtitle's
    // text, so a change to the extractor or to the hash makes all of them
    // stale at once: this pin fails first, and the change needs a migration
    const realFs = (await vi.importActual<typeof import('fs/promises')>('fs/promises')) as typeof import('fs/promises');
    const vtt = await realFs.readFile(`${__dirname}/../test/fixtures/ytdlp-real.vtt`, 'utf-8');

    expect(summaryInputDigest(extractTextFromVttSubtitles(vtt))).toBe(
      'abd7d8764728b9e17f142e3c68728cfb56a791ef4ad520815df7df9c8293d318',
    );
  });
});

describe('estimateTokenCount', () => {
  it('estimates roughly one token per four characters', () => {
    expect(estimateTokenCount('12345678')).toBe(2);
    expect(estimateTokenCount('123456789')).toBe(3);
    expect(estimateTokenCount('')).toBe(0);
  });
});

describe('truncateTextToTokenLimit', () => {
  it('returns short text unchanged', () => {
    expect(truncateTextToTokenLimit('short', 100)).toBe('short');
  });

  it('cuts at a sentence boundary when one is near the limit', () => {
    // 950 chars of filler, a sentence boundary at 950, then a tail that
    // pushes the whole text over the 1000-char budget (250 tokens)
    const text = `${'word '.repeat(190)}. ${'tail '.repeat(30)}`;
    const result = truncateTextToTokenLimit(text, 250); // 1000 chars
    expect(result.length).toBeLessThanOrEqual(1000);
    expect(result.endsWith('.')).toBe(true);
    expect(result).not.toContain('tail');
  });

  it('falls back to a hard cut without a boundary', () => {
    const text = 'no punctuation here just words '.repeat(100);
    const result = truncateTextToTokenLimit(text, 100); // 400 chars
    expect(result.length).toBeLessThanOrEqual(400);
  });
});

describe('isRateLimitError', () => {
  it('recognizes 429 in the top-level status or the wrapped response', () => {
    expect(isRateLimitError(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isRateLimitError({ response: { status: 429 } })).toBe(true);
  });

  it('rejects other statuses and non-objects', () => {
    expect(isRateLimitError(Object.assign(new Error('x'), { status: 500 }))).toBe(false);
    expect(isRateLimitError('nope')).toBe(false);
    expect(isRateLimitError(null)).toBe(false);
  });
});

describe('generateSummary', () => {
  beforeEach(() => {
    // resetAllMocks (not clear): leftover mockResolvedValueOnce queues from
    // a previous test used to leak into the next one.
    vi.resetAllMocks();
    resetInFlightSummaries();
    resetSummarySemaphore();
    clearProviderEnv();
    process.env.OPENAI_API_KEY = 'test-api-key';
    // Production code calls `new OpenAI(...)`, and an arrow function is not
    // constructible: the implementation has to be a function expression. The
    // reference stays lazy, so the factory does not read `mockOpenAIInstance`
    // while the module graph is still initialising.
    // biome-ignore lint/complexity/useArrowFunction: this mock stands in for a class, and an arrow function is not constructible.
    MockedOpenAI.mockImplementation(function () {
      return mockOpenAIInstance as unknown as OpenAI;
    });
    // resolveContainedPath: identity realpath keeps the containment check green
    mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));
    // Atomic text writes go through the mocked handle
    mockedFs.open.mockResolvedValue(mockFileHandle as unknown as import('node:fs/promises').FileHandle);
    mockedFs.rename.mockResolvedValue(undefined);
    mockFileHandle.writeFile.mockResolvedValue(undefined);
    mockFileHandle.sync.mockResolvedValue(undefined);
    mockFileHandle.close.mockResolvedValue(undefined);
    // A summary without a digest file is judged by mtimes: by default the
    // cached summary is NEWER than the subtitles, so an existing cache wins.
    mockedFs.stat.mockImplementation(async (p) => ({ mtimeMs: p.toString().includes('.summary') ? 999 : 1 }) as never);
    mockedFs.rm.mockResolvedValue(undefined);
  });

  it('returns the cached summary without touching OpenAI or the subtitles', async () => {
    // No digest file: a summary cached before digests existed, newer than its subtitle
    mockFiles({ [SUMMARY_PATH]: 'Cached summary' });

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Cached summary', truncated: false });
    expect(mockedFs.readFile).toHaveBeenCalledWith(SUMMARY_PATH, 'utf-8');
    expect(mockedFs.readFile).not.toHaveBeenCalledWith(SUBTITLE_PATH, 'utf-8');
    expect(mockOpenAIInstance.chat.completions.create).not.toHaveBeenCalled();
  });

  it('regenerates when the cached summary is older than the subtitles', async () => {
    // No digest file, and summary mtime 1 < subtitle mtime 2 → stale, regenerate
    mockedFs.stat.mockImplementation(async (p) => ({ mtimeMs: String(p).includes('.summary') ? 1 : 2 }) as never);
    mockFiles({ [SUMMARY_PATH]: 'Stale summary', [SUBTITLE_PATH]: VTT });
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Fresh summary'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Fresh summary', truncated: false });
    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(1);
    const userContent = at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0].messages[1].content as string;
    expect(userContent).toContain('This is a test subtitle');
    expect(mockFileHandle.writeFile).toHaveBeenCalledWith('Fresh summary', 'utf-8');
    expect(mockedFs.rename).toHaveBeenCalledWith(expect.any(String), SUMMARY_PATH);
  });

  it('regenerates when the cache file is empty and writes the new summary back', async () => {
    mockedFs.readFile.mockResolvedValueOnce('' as never);
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Fresh summary'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Fresh summary', truncated: false });
    expect(mockedFs.readFile).toHaveBeenCalledWith(SUBTITLE_PATH, 'utf-8');
    expect(mockFileHandle.writeFile).toHaveBeenCalledWith('Fresh summary', 'utf-8');
  });

  it('stores the digest of the text it summarized, after dropping the old one', async () => {
    mockFiles({ [SUBTITLE_PATH]: VTT });
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Fresh summary'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Fresh summary', truncated: false });
    expect(mockFileHandle.writeFile.mock.calls).toEqual([
      ['Fresh summary', 'utf-8'],
      [VTT_DIGEST, 'utf-8'],
    ]);
    // The old digest goes first and the new one comes last, so a crash in
    // between never pairs a summary with the digest of another text
    expect(writeLog()).toEqual([
      `rm ${DIGEST_PATH}`,
      `rename ${SUMMARY_PATH}`,
      `rm ${TRUNCATED_MARKER_PATH}`,
      `rename ${DIGEST_PATH}`,
    ]);
  });

  it('keeps the digest of the text it sent, though the subtitle changed during the call', async () => {
    const files: Record<string, string> = { [SUBTITLE_PATH]: VTT };
    mockFiles(files);
    mockOpenAIInstance.chat.completions.create.mockImplementation(async () => {
      // An update commits a subtitle with other words while the provider works
      files[SUBTITLE_PATH] = VTT.replace('And another one', 'Something else entirely');
      return mockCompletion('Fresh summary');
    });

    await generateSummary(INPUT);

    // The summary describes the words it was sent, so the next read finds it stale
    expect(mockFileHandle.writeFile.mock.calls).toEqual([
      ['Fresh summary', 'utf-8'],
      [VTT_DIGEST, 'utf-8'],
    ]);
  });

  it('reports truncation for subtitle text over the token budget and persists the marker', async () => {
    // The extracted text alone (timestamps stripped) is ~179k chars ≈ 45k
    // estimated tokens, well over gpt-4o's 25,000-token input budget. Every line differs:
    // copies of one line would collapse into a single one
    const longVtt = `WEBVTT\n\n${Array.from(
      { length: 4000 },
      (_unused, part) => `00:00:01.000 --> 00:00:04.000\nSpoken words, part ${part}, that keep going on. `,
    ).join('\n')}`;
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(longVtt as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary of a long video'));

    const result = await generateSummary(INPUT);

    expect(result.summary).toBe('Summary of a long video');
    expect(result.truncated).toBe(true);
    expect(mockFileHandle.writeFile).toHaveBeenCalledWith('1', 'utf-8');
    expect(mockedFs.rename).toHaveBeenCalledWith(expect.any(String), TRUNCATED_MARKER_PATH);
    // The digest covers the whole text, which is all a later read can hash
    expect(mockFileHandle.writeFile).toHaveBeenCalledWith(
      summaryInputDigest(extractTextFromVttSubtitles(longVtt)),
      'utf-8',
    );
  });

  it('serves the persisted truncated marker with a cached summary', async () => {
    mockFiles({
      [SUMMARY_PATH]: 'Cached summary',
      [TRUNCATED_MARKER_PATH]: '1',
      [DIGEST_PATH]: VTT_DIGEST,
      [SUBTITLE_PATH]: VTT,
    });

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Cached summary', truncated: true });
    expect(mockOpenAIInstance.chat.completions.create).not.toHaveBeenCalled();
  });

  it('sends the cleaned subtitle text to OpenAI, delimited as untrusted data', async () => {
    const vttWithMetadata = `WEBVTT

1
00:00:01.000 --> 00:00:04.000
This is a test subtitle`;
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(vttWithMetadata as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    const createCall = at(mockOpenAIInstance.chat.completions.create.mock.calls, 0);
    const userContent = createCall[0].messages[1].content as string;
    expect(userContent).toContain('This is a test subtitle');
    expect(userContent).toContain('<subtitles>');
    expect(userContent).toContain('</subtitles>');
    expect(userContent).not.toContain('00:00:01.000');
    expect(userContent).not.toContain('WEBVTT');
    const systemContent = createCall[0].messages[0].content as string;
    expect(systemContent).toContain('niezaufane');
  });

  it('hands the model each line of a rolling auto-caption once', async () => {
    // The summary reads the text the index stores: tripled, a rolling track
    // cost three times the tokens and ran past the input budget sooner
    const realFs = (await vi.importActual<typeof import('fs/promises')>('fs/promises')) as typeof import('fs/promises');
    const vtt = await realFs.readFile(`${__dirname}/../test/fixtures/ytdlp-real.vtt`, 'utf-8');
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(vtt as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    const userContent = at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0].messages[1].content as string;
    expect(userContent).toContain(
      "<subtitles>\nwell here's the project in a little more closer to finished form it is off the breadboard\n</subtitles>",
    );
  });

  it('moves to the next model after honoring Retry-After on a 429', async () => {
    vi.useFakeTimers();
    try {
      mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
      mockedFs.readFile.mockResolvedValueOnce(VTT as never);
      mockOpenAIInstance.chat.completions.create
        .mockRejectedValueOnce(rateLimitError())
        .mockResolvedValueOnce({ ...mockCompletion('Summary'), model: 'gpt-4o-mini-2024-07-18' });
      const primaryError = { provider: 'openai', model: 'gpt-4o', status: 'error' };
      const fallbackOk = { provider: 'openai', model: 'gpt-4o-mini', status: 'ok' };
      const errorsBefore = await seriesValue('summary_requests_total', primaryError);
      const answersBefore = await seriesValue('summary_requests_total', fallbackOk);

      const pending = generateSummary(INPUT);
      // The fallback model waits out exactly the Retry-After the provider sent
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS - 1);
      expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(2);
      const result = await pending;

      expect(result.summary).toBe('Summary');
      // The first call used gpt-4o, the fallback gpt-4o-mini
      expect(at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0].model).toBe('gpt-4o');
      expect(at(mockOpenAIInstance.chat.completions.create.mock.calls, 1)[0].model).toBe('gpt-4o-mini');
      // Each attempt counts under the profile it asked, whatever name the answer carries
      expect(await seriesValue('summary_requests_total', primaryError)).toBe(errorsBefore + 1);
      expect(await seriesValue('summary_requests_total', fallbackOk)).toBe(answersBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails fast once every model is rate limited', async () => {
    vi.useFakeTimers();
    try {
      mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
      mockedFs.readFile.mockResolvedValueOnce(VTT as never);
      mockOpenAIInstance.chat.completions.create.mockRejectedValue(rateLimitError());

      const pending = generateSummary(INPUT);
      const expectation = expect(pending).rejects.toThrow('Rate limit exceeded for all models');
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
      expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(2);
      await expectation;
      expect(mockFileHandle.writeFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rethrows non-429 OpenAI errors immediately', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockRejectedValue(new Error('OpenAI API error'));

    await expect(generateSummary(INPUT)).rejects.toThrow('OpenAI API error');
    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(1);
  });

  it('throws when the API response carries no summary', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue({
      model: 'gpt-4o',
      choices: [{}],
    });

    await expect(generateSummary(INPUT)).rejects.toThrow('The openai API did not return a summary');
  });

  it('counts an empty answer as an error, with the tokens it was billed', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {
      /* silence the expected billing log */
    });
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue({
      ...mockCompletion(''),
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
    const gpt4o = { provider: 'openai', model: 'gpt-4o' };
    const okBefore = await seriesValue('summary_requests_total', { ...gpt4o, status: 'ok' });
    const errorsBefore = await seriesValue('summary_requests_total', { ...gpt4o, status: 'error' });
    const promptBefore = await seriesValue('summary_tokens_total', { ...gpt4o, type: 'prompt' });

    await expect(generateSummary(INPUT)).rejects.toThrow('The openai API did not return a summary');

    expect(await seriesValue('summary_requests_total', { ...gpt4o, status: 'ok' })).toBe(okBefore);
    expect(await seriesValue('summary_requests_total', { ...gpt4o, status: 'error' })).toBe(errorsBefore + 1);
    // The provider bills the call whatever it sent back
    expect(await seriesValue('summary_tokens_total', { ...gpt4o, type: 'prompt' })).toBe(promptBefore + 100);
    infoSpy.mockRestore();
  });

  it('propagates subtitle read errors', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockRejectedValueOnce(new Error('Subtitle file not found'));

    await expect(generateSummary(INPUT)).rejects.toThrow('Subtitle file not found');
  });

  it('returns the summary even when writing the cache fails', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockFileHandle.writeFile.mockRejectedValue(new Error('Write failed'));
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    const result = await generateSummary(INPUT);

    expect(result.summary).toBe('Summary');
  });

  it('writes no digest when only the summary write fails', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {
      /* silence the expected save failure */
    });
    mockFiles({
      [SUMMARY_PATH]: 'Old summary',
      [DIGEST_PATH]: summaryInputDigest('Words the subtitle no longer has'),
      [SUBTITLE_PATH]: VTT,
    });
    // A full disk that still takes the 64 bytes of a digest
    mockFileHandle.writeFile.mockImplementation(async (text) => {
      if (text === 'Fresh summary') {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
    });
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Fresh summary'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Fresh summary', truncated: false });
    // The old summary stays without a digest, judged by its file time: the
    // digest of the new words would vouch for it
    expect(writeLog()).toEqual([`rm ${DIGEST_PATH}`]);
    expect(mockFileHandle.writeFile.mock.calls).toEqual([['Fresh summary', 'utf-8']]);
    errorSpy.mockRestore();
  });

  it('writes no digest when writing the truncation marker of a cut input fails', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {
      /* silence the expected save failure */
    });
    // Over gpt-4o's 25,000-token input budget, so the input is cut and the
    // truncation marker (<stem>.summary.truncated) has to be written
    mockFiles({ [SUBTITLE_PATH]: `WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n${'many words '.repeat(12_000)}` });
    mockFileHandle.writeFile.mockImplementation(async (text) => {
      if (text === '1') {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
    });
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary of a long video'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'Summary of a long video', truncated: true });
    expect(writeLog()).not.toContain(`rename ${DIGEST_PATH}`);
    expect(writeLog()).toEqual([`rm ${DIGEST_PATH}`, `rename ${SUMMARY_PATH}`]);
    errorSpy.mockRestore();
  });

  it('refuses a stem that would put the summary outside the folder, before any provider call', async () => {
    // Every cached file sits beside the video as <stem>.summary.*, so a stem
    // with a separator wrote wherever it pointed, after a paid call
    mockedFs.readFile.mockResolvedValue(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await expect(generateSummary({ ...INPUT, baseName: '../escape' })).rejects.toThrow('outside /test/videos');

    expect(MockedOpenAI).not.toHaveBeenCalled();
    expect(mockOpenAIInstance.chat.completions.create).not.toHaveBeenCalled();
    expect(mockedFs.readFile).not.toHaveBeenCalled();
    const touched = [
      ...mockedFs.open.mock.calls.map(([target]) => String(target)),
      ...mockedFs.rename.mock.calls.map(([, target]) => String(target)),
      ...mockedFs.rm.mock.calls.map(([target]) => String(target)),
    ];
    expect(touched).toEqual([]);
  });

  it('requires an API key (typed SummaryUnavailableError naming the variables)', async () => {
    delete process.env.OPENAI_API_KEY;
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));

    const failure = await generateSummary(INPUT).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SummaryUnavailableError);
    expect(failure).toMatchObject({ message: 'OPENAI_API_KEY or DEEPSEEK_API_KEY environment variable is required' });
    expect(mockOpenAIInstance.chat.completions.create).not.toHaveBeenCalled();
  });

  it('names the DeepSeek variable, and only it, when that provider is pinned without a key', async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.SUMMARY_PROVIDER = 'deepseek';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));

    await expect(generateSummary(INPUT)).rejects.toThrow('DEEPSEEK_API_KEY environment variable is required');
    expect(mockOpenAIInstance.chat.completions.create).not.toHaveBeenCalled();
  });

  it('caps concurrent OpenAI calls at MAX_CONCURRENT_GENERATIONS', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);

    let running = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    mockOpenAIInstance.chat.completions.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          running += 1;
          peak = Math.max(peak, running);
          resolvers.push(() => {
            running -= 1;
            resolve(mockCompletion('Summary'));
          });
        }),
    );

    // Three different videos (distinct baseName → no in-flight dedup)
    const calls = [
      generateSummary({ ...INPUT, baseName: 'a' }),
      generateSummary({ ...INPUT, baseName: 'b' }),
      generateSummary({ ...INPUT, baseName: 'c' }),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // With a concurrency cap of 2, the third call must still be waiting.
    expect(activeGenerationCount()).toBe(2);
    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(2);

    resolvers[0]?.();
    await new Promise((resolve) => setImmediate(resolve));
    // After the first release the third call proceeds
    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(3);
    expect(peak).toBeLessThanOrEqual(2);

    resolvers[1]?.();
    resolvers[2]?.();
    await Promise.all(calls);
    expect(activeGenerationCount()).toBe(0);
  });

  it('shares one OpenAI call between concurrent requests for the same video', async () => {
    // Keyed by the summary file path: the second request finds the running call
    // and waits for it before it reads anything
    mockFiles({ [SUBTITLE_PATH]: VTT });
    let resolveCreate: (value: unknown) => void = () => {
      /* replaced by the pending create promise's executor below */
    };
    mockOpenAIInstance.chat.completions.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const first = generateSummary(INPUT);
    const second = generateSummary(INPUT);
    // Both calls are async — let them reach the (single) OpenAI call before
    // resolving it.
    await new Promise((resolve) => setImmediate(resolve));
    resolveCreate(mockCompletion('Shared summary'));
    const [a, b] = await Promise.all([first, second]);

    expect(a).toEqual({ summary: 'Shared summary', truncated: false });
    expect(b).toEqual(a);
    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(1);
    // One summary and its digest: the second request wrote nothing of its own
    expect(mockFileHandle.writeFile.mock.calls).toEqual([
      ['Shared summary', 'utf-8'],
      [VTT_DIGEST, 'utf-8'],
    ]);
  });

  it('lets a POST that arrives during a running call share it, though its own read would end after that call', async () => {
    // Stale by its digest, so every cache read hashes the whole subtitle
    const files: Record<string, string> = {
      [SUMMARY_PATH]: 'Old summary',
      [DIGEST_PATH]: summaryInputDigest('Words the subtitle no longer has'),
      [SUBTITLE_PATH]: VTT,
    };
    // A long subtitle on a slow disk: once the first call runs, a subtitle
    // read lasts until that call has settled
    let readsWaitFor: Promise<unknown> | null = null;
    mockedFs.readFile.mockImplementation(async (target) => {
      if (String(target) === SUBTITLE_PATH && readsWaitFor !== null) {
        await readsWaitFor;
      }
      const content = files[String(target)];
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(target)}'`), {
          code: 'ENOENT',
        });
      }
      return content;
    });
    let callStarted: () => void = () => undefined;
    const inCall = new Promise<void>((resolve) => {
      callStarted = resolve;
    });
    let answerFirst: (value: unknown) => void = () => undefined;
    mockOpenAIInstance.chat.completions.create
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerFirst = resolve;
            callStarted();
          }),
      )
      .mockResolvedValue(mockCompletion('Second summary'));

    const first = generateSummary(INPUT);
    await inCall;
    expect(pendingSummaryCount()).toBe(1);
    readsWaitFor = first.catch(() => undefined);
    const second = generateSummary(INPUT);
    // The second POST gets as far as it can before the first call answers
    await new Promise((resolve) => setImmediate(resolve));
    answerFirst(mockCompletion('Fresh summary'));
    const [a, b] = await Promise.all([first, second]);

    expect(mockOpenAIInstance.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ summary: 'Fresh summary', truncated: false });
    expect(b).toEqual(a);
  });

  it('does not cache a summary cut off by finish_reason=length', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('The video is about', 'length'));

    const result = await generateSummary(INPUT);

    expect(result).toEqual({ summary: 'The video is about', truncated: true });
    expect(mockFileHandle.writeFile).not.toHaveBeenCalled();
    // An older summary and its digest stay as they were: still stale by the
    // digest, and never judged by file times instead
    expect(mockedFs.rm).not.toHaveBeenCalled();
  });

  it('creates the OpenAI client without SDK retries and with a hard timeout', async () => {
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    expect(MockedOpenAI).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      timeout: 60000,
      maxRetries: 0,
      dangerouslyAllowBrowser: false,
    });
  });

  it('switches to DeepSeek on its key alone, with its endpoint and the thinking mode off', async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue({
      ...mockCompletion('DeepSeek summary'),
      model: 'deepseek-flash',
    });

    const result = await generateSummary(INPUT);

    expect(result.summary).toBe('DeepSeek summary');
    expect(MockedOpenAI).toHaveBeenCalledWith({
      apiKey: 'ds-test-key',
      baseURL: 'https://api.deepseek.com',
      timeout: 60000,
      maxRetries: 0,
      dangerouslyAllowBrowser: false,
    });
    const body = at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0];
    expect(body.model).toBe('deepseek-flash');
    // Thinking mode ignores temperature and bills reasoning a summary does not need
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.temperature).toBe(0.7);
    expect(body.max_tokens).toBe(2000);
  });

  it('sends the reasoning effort from `model:effort` and drops the ignored temperature', async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    process.env.DEEPSEEK_MODEL = 'deepseek-v4-pro:max';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    const body = at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0];
    expect(body.model).toBe('deepseek-v4-pro');
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('max');
    expect(body.temperature).toBeUndefined();
    // Reasoning shares the output budget, so the cap is higher than 2000
    expect(body.max_tokens).toBeGreaterThan(2000);
  });

  it('honours DEEPSEEK_MODEL and DEEPSEEK_BASE_URL, which is how the mock server is reached', async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    process.env.DEEPSEEK_MODEL = 'deepseek-v4-pro';
    process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:9999/v1';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    expect(MockedOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'http://127.0.0.1:9999/v1' }));
    expect(at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0].model).toBe('deepseek-v4-pro');
  });

  it('keeps OpenAI when SUMMARY_PROVIDER pins it, even though a DeepSeek key is present', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    process.env.SUMMARY_PROVIDER = 'openai';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue(mockCompletion('Summary'));

    await generateSummary(INPUT);

    expect(MockedOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'test-api-key' }));
    expect(at(mockOpenAIInstance.chat.completions.create.mock.calls, 0)[0].model).toBe('gpt-4o');
  });

  it('labels and prices a summary by the model profile asked, not the snapshot name the answer carries', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {
      /* silence the expected billing log */
    });
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    // OpenAI answers a request for gpt-4o with the dated snapshot that served it
    mockOpenAIInstance.chat.completions.create.mockResolvedValue({
      ...mockCompletion('Summary'),
      model: 'gpt-4o-2024-08-06',
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
    const gpt4o = { provider: 'openai', model: 'gpt-4o' };
    const okBefore = await seriesValue('summary_requests_total', { ...gpt4o, status: 'ok' });
    const promptBefore = await seriesValue('summary_tokens_total', { ...gpt4o, type: 'prompt' });
    const costBefore = await seriesValue('summary_estimated_cost_cents_total', gpt4o);

    await generateSummary(INPUT);

    expect(await seriesValue('summary_requests_total', { ...gpt4o, status: 'ok' })).toBe(okBefore + 1);
    expect(await seriesValue('summary_tokens_total', { ...gpt4o, type: 'prompt' })).toBe(promptBefore + 100);
    // gpt-4o's rate: 100/1M × $2.50 + 50/1M × $10 = $0.00075 = 0.075 cents
    expect(await seriesValue('summary_estimated_cost_cents_total', gpt4o)).toBeCloseTo(costBefore + 0.075);
    expect(
      await seriesValue('summary_estimated_cost_cents_total', { provider: 'openai', model: 'gpt-4o-2024-08-06' }),
    ).toBe(0);
    // The log line keeps the name that answered, the one to quote to the provider
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('provider=openai model=gpt-4o-2024-08-06'));
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('≈0.0750 cents'));
    infoSpy.mockRestore();
  });

  it('prices a DeepSeek summary with the DeepSeek rate, not the OpenAI one', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {
      /* silence the expected billing log */
    });
    delete process.env.OPENAI_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    mockedFs.readFile.mockRejectedValueOnce(new Error('no cache'));
    mockedFs.readFile.mockResolvedValueOnce(VTT as never);
    mockOpenAIInstance.chat.completions.create.mockResolvedValue({
      ...mockCompletion('Summary'),
      model: 'deepseek-flash',
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
    });

    await generateSummary(INPUT);

    // 1000/1M × $0.15 + 100/1M × $0.60 = $0.00021 = 0.021 cents
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('provider=deepseek'));
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('≈0.0210 cents'));
    const costMetric = metricsRegistry.getSingleMetric('summary_estimated_cost_cents_total');
    expect((await costMetric?.get())?.values).toContainEqual(
      expect.objectContaining({ labels: { provider: 'deepseek', model: 'deepseek-flash' } }),
    );
    infoSpy.mockRestore();
  });
});

describe('readCachedSummary', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // No provider configured at all: the GET needs none
    clearProviderEnv();
    mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));
    mockedFs.stat.mockImplementation(async (p) => ({ mtimeMs: String(p).includes('.summary') ? 999 : 1 }) as never);
  });

  it('reads a current summary and its truncation marker without a provider or a write', async () => {
    mockFiles({ [SUMMARY_PATH]: '  Cached summary\n', [TRUNCATED_MARKER_PATH]: '1' });

    await expect(readCachedSummary(INPUT)).resolves.toEqual({ summary: 'Cached summary', truncated: true });

    expect(MockedOpenAI).not.toHaveBeenCalled();
    expect(mockedFs.readFile).not.toHaveBeenCalledWith(SUBTITLE_PATH, 'utf-8');
    expectNoWrites();
  });

  it('reads none for a missing or an empty summary', async () => {
    // A provider is configured, so a read that fell through to generation
    // would reach for the subtitle
    process.env.OPENAI_API_KEY = 'k';
    mockFiles({});
    await expect(readCachedSummary(INPUT)).resolves.toBeNull();

    mockFiles({ [SUMMARY_PATH]: '  \n' });
    await expect(readCachedSummary(INPUT)).resolves.toBeNull();

    expect(mockedFs.readFile).not.toHaveBeenCalledWith(SUBTITLE_PATH, 'utf-8');
    expect(MockedOpenAI).not.toHaveBeenCalled();
  });

  it('keeps a summary whose subtitle still holds the same words, whatever the file times say', async () => {
    // Re-timed cues, or a copy that reset the times: the subtitle looks newer.
    // The digest file may end in a newline, as one written by hand does
    mockedFs.stat.mockImplementation(async (p) => ({ mtimeMs: String(p).includes('.summary') ? 1 : 2 }) as never);
    mockFiles({ [SUMMARY_PATH]: 'Cached summary', [DIGEST_PATH]: `${VTT_DIGEST}\n`, [SUBTITLE_PATH]: VTT });

    await expect(readCachedSummary(INPUT)).resolves.toEqual({ summary: 'Cached summary', truncated: false });
    // The POST serves it too, with no provider configured and no call
    await expect(generateSummary(INPUT)).resolves.toEqual({ summary: 'Cached summary', truncated: false });

    expect(MockedOpenAI).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('reads none when the words changed, even under an older subtitle time', async () => {
    // The summary file is newer, which the old rule, comparing file times, took
    // for current
    mockFiles({
      [SUMMARY_PATH]: 'Cached summary',
      [DIGEST_PATH]: summaryInputDigest('Words the subtitle no longer has'),
      [SUBTITLE_PATH]: VTT,
    });

    await expect(readCachedSummary(INPUT)).resolves.toBeNull();
    expectNoWrites();
  });

  it('reads none when the digest file cannot be read', async () => {
    // Only a missing digest means a summary from before digests existed
    mockedFs.readFile.mockImplementation(async (target) => {
      if (String(target) === DIGEST_PATH) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return String(target) === SUMMARY_PATH ? 'Cached summary' : VTT;
    });

    await expect(readCachedSummary(INPUT)).resolves.toBeNull();
  });

  it('reads none when the subtitle beside a digest cannot be read', async () => {
    // A digest is checked against the words, and a subtitle that resolves but
    // cannot be read proves nothing either way
    mockedFs.readFile.mockImplementation(async (target) => {
      if (String(target) === SUBTITLE_PATH) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return String(target) === DIGEST_PATH ? VTT_DIGEST : 'Cached summary';
    });

    await expect(readCachedSummary(INPUT)).resolves.toBeNull();
    expectNoWrites();
  });

  it('judges a summary without a digest file by file times, as before digests existed', async () => {
    mockFiles({ [SUMMARY_PATH]: 'Cached summary', [SUBTITLE_PATH]: VTT });
    await expect(readCachedSummary(INPUT)).resolves.toEqual({ summary: 'Cached summary', truncated: false });
    expect(mockedFs.readFile).not.toHaveBeenCalledWith(SUBTITLE_PATH, 'utf-8');

    mockedFs.stat.mockImplementation(async (p) => ({ mtimeMs: String(p).includes('.summary') ? 1 : 2 }) as never);
    await expect(readCachedSummary(INPUT)).resolves.toBeNull();
    expectNoWrites();
  });

  it('reads none when the subtitle cannot be resolved', async () => {
    mockedFs.realpath.mockImplementation(async (p) => {
      if (String(p) === SUBTITLE_PATH) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${SUBTITLE_PATH}'`), {
          code: 'ENOENT',
        });
      }
      return String(p);
    });
    mockFiles({ [SUMMARY_PATH]: 'Cached summary' });

    await expect(readCachedSummary(INPUT)).resolves.toBeNull();
  });

  it('reads none for a stem that is not one path segment, without touching the disk', async () => {
    // The stem stays inside the folder on purpose: one that climbs out ('../x')
    // is refused by the containment check before realpath runs, with or
    // without the one-path-segment check this test is about
    mockFiles({ '/test/videos/sub/x.summary.txt': 'Planted summary' });

    await expect(readCachedSummary({ ...INPUT, baseName: 'sub/x' })).resolves.toBeNull();

    expect(mockedFs.realpath).not.toHaveBeenCalled();
    expect(mockedFs.stat).not.toHaveBeenCalled();
    expect(mockedFs.readFile).not.toHaveBeenCalled();
  });
});

describe('canGenerateSummary', () => {
  beforeEach(clearProviderEnv);

  it('follows the provider configuration', () => {
    process.env.OPENAI_API_KEY = 'k';
    expect(canGenerateSummary()).toBe(true);

    delete process.env.OPENAI_API_KEY;
    expect(canGenerateSummary()).toBe(false);

    process.env.OPENAI_API_KEY = 'k';
    process.env.SUMMARY_PROVIDER = 'deepseek';
    expect(canGenerateSummary()).toBe(false);

    process.env.DEEPSEEK_API_KEY = 'd';
    expect(canGenerateSummary()).toBe(true);
  });
});
