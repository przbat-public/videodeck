import { extractYtDlpProgress, isYtDlpProgressLine } from '@videodeck/shared/progress';
import { extractYoutubeVideoId, toChannelUrl, toWatchUrl } from '@videodeck/shared/youtube';
import * as fc from 'fast-check';
import { extractTextFromVttSubtitles } from './services/summaryService';
import { findVideoFiles, groupFilesByStemPrefix } from './services/videoScanner';
import { runPool } from './utils/runPool';
import { stripVttCueSettings } from './utils/vttUtils';

/**
 * Property-based tests: invariants that must hold for EVERY input, not just
 * the examples. fast-check generates (and shrinks) counterexamples.
 */

/**
 * Far above what an anchored parse of a 2,000-digit line costs (microseconds)
 * and far below what a backtracking one costs (about a second), so neither a
 * slow runner nor a fast one can flip the linear-time check
 */
const PROGRESS_PARSE_BUDGET_MS = 50;

describe('extractTextFromVttSubtitles', () => {
  it('never throws and never leaks markup/metadata', async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        const text = extractTextFromVttSubtitles(input);
        expect(text).not.toContain('-->');
        // text may legitimately contain < and >, but never yt-dlp's tags
        expect(text).not.toMatch(/<\d+:\d{2}:\d{2}\.\d{3}>/);
        expect(text).not.toMatch(/<\d{2}:\d{2}\.\d{3}>/);
        expect(text).not.toMatch(/<\/?c>/);
        expect(text).not.toContain('WEBVTT');
        expect(text).not.toMatch(/^(Kind|Language|Style):/);
      }),
    );
  });

  it('is idempotent on its own output', async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        const once = extractTextFromVttSubtitles(input);
        expect(extractTextFromVttSubtitles(once)).toBe(once);
      }),
    );
  });
});

describe('extractYtDlpProgress', () => {
  it('returns undefined or a percentage within 0..100 for any line', async () => {
    await fc.assert(
      fc.property(fc.string(), (line) => {
        const progress = extractYtDlpProgress(line);
        if (progress !== undefined) {
          expect(progress).toBeGreaterThanOrEqual(0);
          expect(progress).toBeLessThanOrEqual(100);
        }
      }),
    );
  });

  it('reads any percentage it is given', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), (percent) => {
        expect(extractYtDlpProgress(`[download] ${percent}% of 10MiB`)).toBe(percent);
      }),
    );
  });

  it('reads the --progress-template line every job prints', () => {
    expect(extractYtDlpProgress('download  12.3% (1.10GiB @ 69.50MiB/s, ETA 00:14)')).toBe(12.3);
    expect(extractYtDlpProgress('download  100% (10MiB @ 1MiB/s, ETA 00:00)')).toBe(100);
  });

  it('reads no percentage from a file name or an error line', () => {
    // A title reaches the log through the Destination line, and an error can
    // quote a figure; neither tells how far the download got
    expect(extractYtDlpProgress('[download] Destination: 20240101_50%_off.f137.mp4')).toBeUndefined();
    expect(extractYtDlpProgress('[download] Destination: 20240101_100%_off_dQw4w9WgXcQ.f137.mp4')).toBeUndefined();
    expect(extractYtDlpProgress('[download] Destination: 20240101_Project_completed_dQw4w9WgXcQ.mp4')).toBeUndefined();
    expect(extractYtDlpProgress('ERROR: something failed at 42%')).toBeUndefined();
  });

  it('reads a percentage only from a line isYtDlpProgressLine flags', async () => {
    // The queue log hides exactly the lines isYtDlpProgressLine flags, so a
    // percentage read from any other line moves the bar from a line still shown
    await fc.assert(
      fc.property(fc.string(), fc.integer({ min: 0, max: 100 }), fc.string(), (head, percent, tail) => {
        const line = `${head}${percent}%${tail}`;
        if (extractYtDlpProgress(line) !== undefined) {
          expect(isYtDlpProgressLine(line)).toBe(true);
        }
      }),
    );
  });

  it('parses a long run of digits in linear time', () => {
    // An unanchored /(-?\d+\.?\d*)%/ backtracks from every start position, about
    // a second for these 2,000 digits; an anchored match takes microseconds
    const line = `[download] ${'9'.repeat(2000)}x`;
    const started = performance.now();
    extractYtDlpProgress(line);
    expect(performance.now() - started).toBeLessThan(PROGRESS_PARSE_BUDGET_MS);
  });
});

describe('isYtDlpProgressLine', () => {
  it('flags only the two exact progress formats', () => {
    expect(isYtDlpProgressLine('download  12.3% (1.10GiB @ 69.50MiB/s, ETA 00:14)')).toBe(true);
    expect(isYtDlpProgressLine('[download]  45.2% of 123.45MiB at 1.23MiB/s ETA 00:45')).toBe(true);
    expect(isYtDlpProgressLine('download  100% (10MiB @ 1MiB/s, ETA 00:00)')).toBe(true);
  });

  it('never flags routine or error lines, whatever percent they mention', () => {
    expect(isYtDlpProgressLine('[download] Destination: video.mp4')).toBe(false);
    expect(isYtDlpProgressLine('[Merger] Merging formats into "video.mp4"')).toBe(false);
    expect(isYtDlpProgressLine('[download] video has already been recorded in the archive')).toBe(false);
    expect(isYtDlpProgressLine('ERROR: something failed at 42%')).toBe(false);
    expect(isYtDlpProgressLine('download failed at 99%')).toBe(false);
    expect(isYtDlpProgressLine('')).toBe(false);
  });

  it('is a property of the string itself, for any line', async () => {
    await fc.assert(
      fc.property(fc.string(), (line) => {
        expect(typeof isYtDlpProgressLine(line)).toBe('boolean');
      }),
    );
  });
});

describe('extractYoutubeVideoId', () => {
  it('returns null or exactly an 11-character id for any URL', async () => {
    await fc.assert(
      fc.property(fc.string(), (url) => {
        const id = extractYoutubeVideoId(url);
        if (id !== null) {
          expect(id).toMatch(/^[a-zA-Z0-9_-]{11}$/);
        }
      }),
    );
  });

  it('toWatchUrl produces a URL the extractor reads back, for any valid id', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9_-]{11}$/), (id) => {
        expect(extractYoutubeVideoId(toWatchUrl(id))).toBe(id);
      }),
    );
  });

  it('toWatchUrl never carries playlist context', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9_-]{11}$/), (id) => {
        const url = toWatchUrl(id);
        expect(url).not.toContain('list=');
        expect(url).not.toContain('index=');
      }),
    );
  });

  it('reads the id from every host shape the embed code produces', () => {
    const id = 'dQw4w9WgXcQ';
    // The allowlist doubles as the server's SSRF guard, so it only ever holds
    // real YouTube hosts; the www form is the one the embed snippets emit.
    const urls = [
      `https://www.youtube-nocookie.com/embed/${id}`,
      `https://youtube-nocookie.com/embed/${id}`,
      `https://www.youtube.com/shorts/${id}`,
      `https://youtu.be/${id}`,
      `https://m.youtube.com/watch?v=${id}`,
    ];
    for (const url of urls) {
      expect({ url, id: extractYoutubeVideoId(url) }).toEqual({ url, id });
    }
    expect(extractYoutubeVideoId(`https://www.youtube-nocookie.com.evil.test/embed/${id}`)).toBeNull();
  });
});

describe('toChannelUrl', () => {
  /** The authority (host and port) a generic URL parser, such as yt-dlp's urlsplit, reads */
  const authorityOf = (url: string) => /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1];
  const part = fc.constantFrom(
    '\\',
    '@',
    ':',
    '?',
    '#',
    '/',
    '%5C',
    '%40',
    ' ',
    '\t',
    '..',
    'evil.example',
    '127.0.0.1:9200',
    'www.youtube.com',
    '@h',
    'videos',
    'channel',
    'UC1',
    'user',
    'x',
  );
  const candidate = fc
    .tuple(
      fc.constantFrom('https://', 'HTTPS://', 'https:\\\\', 'https:/', 'http://'),
      fc.array(part, { maxLength: 8 }),
    )
    .map(([scheme, parts]) => scheme + parts.join(''));

  it('rebuilds a channel URL from its host and path alone', () => {
    expect(toChannelUrl('https://www.youtube.com/@a?si=xyz')).toBe('https://www.youtube.com/@a');
    expect(toChannelUrl('https://www.youtube.com:8443/@a/videos#top')).toBe('https://www.youtube.com/@a/videos');
    expect(toChannelUrl('https://www.youtube.com/@a/')).toBe('https://www.youtube.com/@a');
    expect(toChannelUrl('https://www.youtube.com')).toBe('https://www.youtube.com');
  });

  it("refuses the forms where the WHATWG URL parser (Node's URL) and urlsplit read different hosts", () => {
    expect(toChannelUrl('https://www.youtube.com\\@127.0.0.1:9200')).toBeNull();
    expect(toChannelUrl('https://user@www.youtube.com/@a')).toBeNull();
    expect(toChannelUrl('https://www.youtube.com/watch?v=abcdefghijk')).toBeNull();
  });

  it('hands on only a URL whose authority every parser reads as its YouTube host', async () => {
    await fc.assert(
      fc.property(candidate, (raw) => {
        const rebuilt = toChannelUrl(raw);
        if (rebuilt !== null) {
          expect(authorityOf(rebuilt)).toBe(new URL(rebuilt).hostname);
          expect(toChannelUrl(rebuilt)).toBe(rebuilt);
        }
      }),
      { numRuns: 2000 },
    );
  });
});

describe('stripVttCueSettings', () => {
  it('never leaves cue settings behind, for any input', async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        const output = stripVttCueSettings(input);
        // timing lines must be bare timestamps, nothing position/align-ish
        for (const line of output.split('\n')) {
          if (line.includes('-->')) {
            expect(line).not.toMatch(/\s+(?:align|position|line|vertical|size):/);
          }
        }
      }),
    );
  });

  it('strips any settings tail from a cue line, leaving the bare timestamps', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (settings) => {
        const withoutNewlines = settings.replace(/\r?\n/g, ' ');
        const line = `00:00:01.000 --> 00:00:02.000${withoutNewlines ? ` ${withoutNewlines}` : ''}`;
        expect(stripVttCueSettings(line)).toBe('00:00:01.000 --> 00:00:02.000');
      }),
    );
  });
});

describe('runPool', () => {
  it('processes every item exactly once, whatever the input and concurrency', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer(), { maxLength: 40 }),
        fc.integer({ min: 1, max: 8 }),
        async (items, concurrency) => {
          const seen: number[] = [];
          await runPool(items, concurrency, async (item) => {
            seen.push(item);
          });
          expect([...seen].sort((a, b) => a - b)).toEqual([...items].sort((a, b) => a - b));
        },
      ),
    );
  });
});

describe('groupFilesByStemPrefix', () => {
  /**
   * What the sidecar rules look at: media in either case, images of each kind
   * and size, subtitles, other metadata and a name that is the stem alone. The
   * `.5` names make the sibling video `<stem>.5`, as "Part 1.5" is beside
   * "Part 1": its metadata, its media, and a thumbnail and subtitles that read
   * like a size and languages of the stem.
   */
  const SIDECARS = [
    '.info.json',
    '.mp4',
    '.MP4',
    '.mkv',
    '.webp',
    '.jpg',
    '.jpeg',
    '.png',
    '.WEBP',
    '.mp4_4.webp',
    '.2.jpg',
    '.vtt',
    '.en.vtt',
    '.pl.vtt',
    '.description',
    '',
    '.5.info.json',
    '.5.mp4',
    '.5.webp',
    '.5.vtt',
    '.5.en.vtt',
  ];

  /** A few stems, dots in them included, and a shuffled part of their sidecars as the folder listing */
  const folderArb = fc.uniqueArray(fc.stringMatching(/^[aB.]{1,3}$/), { minLength: 1, maxLength: 4 }).chain((stems) =>
    fc.record({
      stems: fc.constant(stems),
      listing: fc.shuffledSubarray(stems.flatMap((stem) => SIDECARS.map((sidecar) => `${stem}${sidecar}`))),
    }),
  );

  it("gives findVideoFiles the answer of the whole listing from a stem's group alone", async () => {
    // A rule that wrongly reads another stem's sibling gives a different answer
    // only for a listing that keeps that sibling's files and drops the stem's
    // own. The default 100 runs missed that case for about three seeds in ten,
    // so this test asks for 500 runs, which take about 40 ms
    await fc.assert(
      fc.property(folderArb, ({ stems, listing }) => {
        const groups = groupFilesByStemPrefix(listing);
        for (const stem of [...stems, ...stems.map((each) => `${each}.5`)]) {
          expect(findVideoFiles(stem, groups.get(stem) ?? [])).toEqual(findVideoFiles(stem, listing));
        }
      }),
      { numRuns: 500 },
    );
  });
});
