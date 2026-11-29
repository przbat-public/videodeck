import fs from 'node:fs/promises';
import path from 'node:path';
import type { JobType } from '@videodeck/shared/api';
import { describeError } from '../utils/logThrottle';
import { errnoCode, isRecord } from '../utils/objectUtils';
import { isSafeVideoStem } from '../utils/videoStem';

/**
 * Subtitles for videos YouTube dubs automatically.
 *
 * Such a video has one automatic caption track per audio language. yt-dlp
 * lists the captions of the original audio as `<lang>-orig`, and its plain
 * `<lang>` entry also holds translations into that language from the dubbed
 * tracks. Asked for `en`, yt-dlp can pick such a translation, which YouTube
 * answers with HTTP 429 (Too Many Requests); under `-i` yt-dlp prints a
 * warning and goes on, and the video ended up with no subtitle at all. So
 * every plain language code is asked for together with its `-orig` twin
 * (ytdlp.ts), and once the run is over this module turns the `-orig` file
 * into the plain `<stem>.<lang>.vtt`. Search, the player, the missing-subtitle
 * check, summaries and the merge of a staged run (refreshStaging.ts) only
 * ever read the plain name. For a video without dubbing both entries are the
 * same track, and the two files hold the same text.
 */

/** `en`, `pt-BR`, `zh-Hans`: the shape of a language code yt-dlp may list with an `-orig` twin */
const LANGUAGE_CODE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/;
const ORIGINAL_SUFFIX = '-orig';

/**
 * Above this size an info.json is not read for its human tracks, the same cap
 * refreshStaging.ts puts on a merge: parsing a file of a few hundred MB can
 * exhaust the heap, and the job a restart restores would do it again.
 */
const MAX_INFO_BYTES = 128 * 1024 * 1024;

/**
 * The original-language twin of a plain language code (`en` gives
 * `en-orig`), or undefined for any other selector a folder's `subLangs` can
 * hold: `all`, a regular expression such as `en.*`, an exclusion such as
 * `-live_chat`, or an `-orig` code written out.
 */
export function originalCaptionsOf(selector: string): string | undefined {
  if (selector === 'all' || selector.endsWith(ORIGINAL_SUFFIX) || !LANGUAGE_CODE_RE.test(selector)) {
    return undefined;
  }
  return `${selector}${ORIGINAL_SUFFIX}`;
}

/**
 * `fresh`: the run wrote the plain file as well (a download, or a staged run
 * before its merge), so machine captions there make way for the
 * original-language ones. `fill-gaps`: either file can be an archived one (a
 * sidecar repair), which is never replaced or removed.
 */
export type AdoptMode = 'fresh' | 'fill-gaps';

/** What is at a path, without following a link: only a regular file counts as a subtitle */
async function entryAt(file: string): Promise<'file' | 'other' | 'none'> {
  try {
    return (await fs.lstat(file)).isFile() ? 'file' : 'other';
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return 'none';
    }
    throw error;
  }
}

/** One language: the log lines of turning `<stem>.<lang>-orig.vtt` into `<stem>.<lang>.vtt` */
async function adoptLanguage(
  dir: string,
  stem: string,
  lang: string,
  mode: AdoptMode,
  humanLangs: ReadonlySet<string>,
  writtenByRun: ReadonlySet<string>,
): Promise<string[]> {
  const original = `${lang}${ORIGINAL_SUFFIX}`;
  const plainName = `${stem}.${lang}.vtt`;
  const originalName = `${stem}.${original}.vtt`;
  const plain = path.join(dir, plainName);
  const orig = path.join(dir, originalName);
  try {
    const [origEntry, plainEntry] = await Promise.all([entryAt(orig), entryAt(plain)]);
    if (origEntry === 'other' || plainEntry === 'other') {
      return [
        `left the ${lang} subtitles alone: ${origEntry === 'other' ? originalName : plainName} is not a regular file`,
      ];
    }
    if (origEntry === 'none') {
      return plainEntry === 'none' ? [`no ${lang} subtitles could be fetched this run`] : [];
    }
    if (plainEntry === 'none') {
      await fs.rename(orig, plain);
      return [`saved the original-language ${lang} captions (${original}) as the ${lang} subtitles`];
    }
    if (mode === 'fresh') {
      // Both files came from this run: machine captions make way for the
      // original-language ones, a human track stays
      await (humanLangs.has(lang) ? fs.unlink(orig) : fs.rename(orig, plain));
    } else if (writtenByRun.has(originalName)) {
      // The run found the plain file in place and fetched the `-orig` one
      // anyway; one it did not write is archived, and stays
      await fs.unlink(orig);
    }
    return [];
  } catch (error) {
    return [`could not put the original-language ${lang} captions in place: ${describeError(error)}`];
  }
}

/**
 * Turn the original-language captions a run wrote into the plain subtitle
 * files of `stem` in `dir`, for each plain language code of `subLangs`:
 * - no `<stem>.<lang>-orig.vtt`: nothing to do;
 * - no `<stem>.<lang>.vtt`: the `-orig` file takes the plain name;
 * - both, in `fresh` mode, and `lang` not in `humanLangs`: the `-orig` file
 *   replaces the plain one, which may be a translation from another audio
 *   track;
 * - both, in `fresh` mode, and `lang` a human track: the plain file stays and
 *   the `-orig` one is removed;
 * - both, in `fill-gaps` mode: the plain file stays, and the `-orig` one is
 *   removed only when this run wrote it (`writtenByRun`, the file names yt-dlp
 *   announced), since an `-orig` file it did not write is archived.
 *
 * Only regular files count, and a link is never followed or moved. The names
 * are built from a stem that is one path segment, so nothing outside `dir` is
 * touched. Returns the lines for the job log: a language no subtitle arrived
 * for, a file left alone, a failure. A failure on one language is a line, not
 * an exception.
 */
export async function adoptOriginalSubtitles(
  dir: string,
  stem: string,
  subLangs: readonly string[],
  mode: AdoptMode,
  humanLangs: ReadonlySet<string>,
  writtenByRun: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (!isSafeVideoStem(stem)) {
    return [`left the subtitles alone: ${JSON.stringify(stem)} is not a usable file name`];
  }
  const lines: string[] = [];
  for (const lang of new Set(subLangs)) {
    if (originalCaptionsOf(lang) !== undefined) {
      lines.push(...(await adoptLanguage(dir, stem, lang, mode, humanLangs, writtenByRun)));
    }
  }
  return lines;
}

/** A queue job that wrote into its channel folder rather than a staging directory */
export interface InPlaceRun {
  /** A download names a new stem; any other job works on `baseName` */
  type: JobType;
  folderPath: string;
  videoId: string;
  baseName?: string | undefined;
  /** The subtitle languages the run asked yt-dlp for */
  subLangs: readonly string[];
  /** Whether the run asked yt-dlp for human tracks (no `--no-write-subs`) */
  requestsHumanSubtitles: boolean;
  /** The file names the run announced with `[download] Destination:` */
  writtenFiles: readonly string[];
}

/**
 * The stem a download wrote: new download names end in the video id. The
 * stem of an `-orig` file comes first, then the one of the info.json; the
 * latter is how a download that brought no subtitle at all gets its log line.
 */
async function findDownloadStem(run: InPlaceRun, originals: readonly string[]): Promise<string | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(run.folderPath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const idSuffix = `_${run.videoId}`;
  for (const suffix of [...originals.map((original) => `.${original}.vtt`), '.info.json']) {
    const name = names.find(
      (candidate) => candidate.endsWith(suffix) && candidate.slice(0, -suffix.length).endsWith(idSuffix),
    );
    if (name !== undefined) {
      return name.slice(0, -suffix.length);
    }
  }
  return undefined;
}

/**
 * The human tracks an info.json lists under `subtitles`, or null when it
 * cannot be read: missing, too large, not a regular file, or not a JSON
 * object.
 */
async function listedHumanTracks(file: string): Promise<Set<string> | null> {
  try {
    const stats = await fs.stat(file);
    if (!stats.isFile() || stats.size > MAX_INFO_BYTES) {
      return null;
    }
    const info: unknown = JSON.parse(await fs.readFile(file, 'utf-8'));
    if (!isRecord(info)) {
      return null;
    }
    return new Set(isRecord(info.subtitles) ? Object.keys(info.subtitles) : []);
  } catch {
    return null;
  }
}

/**
 * The step for a job that wrote in place, run before the folder index
 * refresh so the index and the search index see the final files. A download
 * runs in `fresh` mode, with the human tracks its info.json lists (none when
 * the folder turned human tracks off, every language when the info.json
 * cannot be read, which keeps the plain file). A sidecar repair only fills
 * gaps under its stem, since the plain file there can be an archived one.
 * Nothing is done when no stem is found.
 */
export async function adoptOriginalSubtitlesInPlace(run: InPlaceRun): Promise<string[]> {
  const originals = run.subLangs.flatMap((selector) => originalCaptionsOf(selector) ?? []);
  if (originals.length === 0) {
    return [];
  }
  if (run.type !== 'download') {
    return run.baseName === undefined
      ? []
      : adoptOriginalSubtitles(
          run.folderPath,
          run.baseName,
          run.subLangs,
          'fill-gaps',
          new Set(),
          new Set(run.writtenFiles),
        );
  }
  const stem = await findDownloadStem(run, originals);
  if (stem === undefined) {
    return [];
  }
  const humanLangs = run.requestsHumanSubtitles
    ? ((await listedHumanTracks(path.join(run.folderPath, `${stem}.info.json`))) ?? new Set(run.subLangs))
    : new Set<string>();
  return adoptOriginalSubtitles(run.folderPath, stem, run.subLangs, 'fresh', humanLangs);
}
