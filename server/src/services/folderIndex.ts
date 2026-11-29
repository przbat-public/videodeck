import { constants as bufferConstants } from 'node:buffer';
import { createReadStream, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listVisibleFiles as sharedListVisibleFiles, writeJsonAtomic } from '../utils/fsUtils';
import { type InfoJsonFlags, scanInfoJsonFlags } from '../utils/infoJsonFlags';
import { logger } from '../utils/logger';
import { runPool } from '../utils/runPool';
import { createSingleFlight } from '../utils/singleFlight';
import { findThumbnailFile } from '../utils/thumbnails';
import { isSafeVideoStem } from '../utils/videoStem';
import { findSubtitleFiles } from '../utils/vttUtils';

/**
 * Per-folder index of downloaded videos.
 *
 * Replaces the previous approach of reading and JSON-parsing every `.info.json`
 * in a folder on each request. The index is a small hidden file
 * (`.videos-index.json`) mapping YouTube video id -> { baseName, infoMtime,
 * title, what the download left on disk }. Alongside it we maintain yt-dlp's
 * `archive.txt` (`youtube <id>` per line) so yt-dlp itself never re-downloads a
 * video whose title changed.
 *
 * The index is derived from disk state and can be rebuilt at any time.
 * archive.txt is not: yt-dlp runs outside the app use it too, and the disk
 * cannot account for every line in it, so this module only ever adds lines,
 * and only the archive reconcile in archive.ts (which compares archive.txt
 * with the disk) removes them.
 * Version 2 added the per-file facts (`subtitleLangs`, `hasComments`,
 * `hasDescription`, `videoBytes`); a version 1 file is rebuilt on read, because
 * its entries cannot answer what a video is still missing.
 */

export const INDEX_FILE = '.videos-index.json';
export const ARCHIVE_FILE = 'archive.txt';
/**
 * Stored shape of `.videos-index.json`. Bumping it makes every folder rebuild
 * once on the next read, which is what a new per-entry field needs; the file is
 * derived state, so a rebuild loses nothing.
 */
export const INDEX_VERSION = 2;
const INFO_SUFFIX = '.info.json';
const VIDEO_EXTENSIONS = ['.mp4', '.mkv'];
const ID_HEAD_BYTES = 8 * 1024;
/**
 * Chunk size of the scan for the comment flag (utils/infoJsonFlags.ts). The
 * scan stops at the first comment, which yt-dlp writes after the metadata.
 */
const INFO_SCAN_CHUNK_BYTES = 64 * 1024;
/**
 * The largest info.json parsed whole. Beyond the longest string V8 (Node's
 * JavaScript engine) can hold, 536,870,888 UTF-16 code units on Node 24,
 * readFile cannot return the file at all, and a UTF-8 file never decodes to
 * more code units than it has bytes. For a larger file only the head is
 * parsed, for the id and the title that yt-dlp writes first; the index's
 * comment flags come from a scan, which has no such limit.
 */
export const MAX_INFO_JSON_BYTES = bufferConstants.MAX_STRING_LENGTH;
/** How many info.json files are inspected at once when (re)building the index */
const INDEX_REBUILD_CONCURRENCY = 8;

export interface FolderIndexEntry {
  /** File stem shared by the video and all its sidecar files */
  baseName: string;
  /** Video file name (with extension) */
  videoFile: string;
  /** ISO mtime of the .info.json — used as "last updated" */
  infoMtime: string;
  /** Video title from the info.json; absent in entries written before titles were recorded */
  title?: string;
  /** Subtitle languages on disk (`en`, `pl`, …), sorted; [] when there are none */
  subtitleLangs: string[];
  /** Whether the info.json carries a non-empty comment list */
  hasComments: boolean;
  /** Whether a `.description` sidecar sits next to the video */
  hasDescription: boolean;
  /** Whether a thumbnail sits next to the video, by the index's rule (utils/thumbnails.ts) */
  hasThumbnail: boolean;
  /** Size of the video file in bytes, for the detail panel (0 when unreadable) */
  videoBytes: number;
  /** Size of the info.json in bytes, which is where the comments live */
  infoBytes: number;
}

/**
 * The per-file facts one index entry records. Kept apart from the entry so the
 * rebuild, the incremental refresh and the stored-file reader build them the
 * same way instead of each answering "what is on disk" on its own.
 */
export interface EntryFiles {
  videoFile: string;
  subtitleLangs: string[];
  hasComments: boolean;
  hasDescription: boolean;
  hasThumbnail: boolean;
  videoBytes: number;
  infoBytes: number;
}

export interface FolderIndex {
  version: 2;
  builtAt: string;
  entries: Record<string, FolderIndexEntry>;
}

export interface DownloadStatuses {
  downloadStatuses: Record<string, boolean>;
  lastUpdatedDates: Record<string, string>;
}

/**
 * Extract the top-level `id` from the beginning of a yt-dlp info.json.
 * yt-dlp writes `id` as the first key, so a cheap regex on the file head is
 * enough in practice; callers fall back to a full parse when this fails.
 */
export function extractVideoIdFromHead(head: string): string | null {
  const match = head.match(/^\s*\{\s*"id"\s*:\s*"([^"]+)"/);
  return match?.[1] ?? null;
}

/** The `title` string literal when it directly follows the leading `id` */
const TITLE_AFTER_ID_RE = /^\s*\{\s*"id"\s*:\s*"[^"]+"\s*,\s*"title"\s*:\s*("(?:[^"\\]|\\.)*")/;

/**
 * Extract the `title` yt-dlp writes right after `id`, unescaped. Null when it
 * is somewhere else or cut off by the head; the caller then records no title
 * rather than parsing a multi-megabyte file for it.
 */
export function extractTitleFromHead(head: string): string | null {
  const literal = head.match(TITLE_AFTER_ID_RE)?.[1];
  if (literal === undefined) {
    return null;
  }
  try {
    const title: unknown = JSON.parse(literal);
    return typeof title === 'string' ? title : null;
  } catch {
    return null;
  }
}

export interface VideoHead {
  id: string;
  title?: string;
}

function toVideoHead(id: string, title: unknown): VideoHead {
  return typeof title === 'string' ? { id, title } : { id };
}

/**
 * The id and the title of a video from the head of its info.json, with a full
 * parse as the fallback for a file whose id is not the first key. Null when
 * neither finds an id, or when the fallback would have to read a file past
 * MAX_INFO_JSON_BYTES.
 */
export async function readVideoHead(infoPath: string): Promise<VideoHead | null> {
  const handle = await fs.open(infoPath, 'r');
  let size: number;
  try {
    const buffer = Buffer.alloc(ID_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, ID_HEAD_BYTES, 0);
    const head = buffer.subarray(0, bytesRead).toString('utf-8');
    const fromHead = extractVideoIdFromHead(head);
    if (fromHead) {
      return toVideoHead(fromHead, extractTitleFromHead(head));
    }
    size = (await handle.stat()).size;
  } finally {
    await handle.close();
  }
  if (size > MAX_INFO_JSON_BYTES) {
    return null;
  }

  // Fallback: full parse (rare, e.g. reformatted files)
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(infoPath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || !('id' in parsed)) {
      return null;
    }
    if (typeof parsed.id !== 'string' || parsed.id.length === 0) {
      return null;
    }
    return toVideoHead(parsed.id, 'title' in parsed ? parsed.title : undefined);
  } catch {
    return null;
  }
}

function toIndexEntry(head: VideoHead, baseName: string, files: EntryFiles, infoMtime: Date): FolderIndexEntry {
  const entry: FolderIndexEntry = {
    baseName,
    videoFile: files.videoFile,
    infoMtime: infoMtime.toISOString(),
    subtitleLangs: files.subtitleLangs,
    hasComments: files.hasComments,
    hasDescription: files.hasDescription,
    hasThumbnail: files.hasThumbnail,
    videoBytes: files.videoBytes,
    infoBytes: files.infoBytes,
  };
  if (head.title !== undefined) {
    entry.title = head.title;
  }
  return entry;
}

/** `<stem>.en.vtt`, `<stem>.pt-BR.vtt` → the language selector yt-dlp used */
const SUBTITLE_LANG_RE = /\.([A-Za-z][A-Za-z0-9_-]*)\.vtt$/;

/**
 * The subtitle languages of one video, sorted, from its subtitles by the rule
 * the search index uses (utils/vttUtils.ts), so the captions of a sibling
 * video (one whose stem is this stem plus a dot and more) are not counted. A
 * file whose name is the stem plus `.vtt` alone belongs to the video
 * but names no language, so it is left out: the badges report languages, not a
 * file count.
 */
function subtitleLangsOf(baseName: string, files: Set<string>): string[] {
  const langs = new Set<string>();
  for (const file of findSubtitleFiles(baseName, files)) {
    const match = SUBTITLE_LANG_RE.exec(file.slice(baseName.length));
    if (match?.[1] !== undefined) {
      langs.add(match[1]);
    }
  }
  return [...langs].sort((a, b) => a.localeCompare(b));
}

/**
 * Whether the info.json carries comments, and whether it counts as a
 * description source. Comments are what make the file large: a channel with
 * comments on averages over a megabyte per video, most of it the comment
 * list, which yt-dlp writes last. So the file is scanned rather than parsed
 * (utils/infoJsonFlags.ts), up to the first comment once the description is
 * known, and a file of any size, even one larger than the longest string V8
 * can hold, costs one read chunk of memory.
 */
async function readInfoExtras(infoPath: string): Promise<InfoJsonFlags> {
  try {
    return await scanInfoJsonFlags(createReadStream(infoPath, { highWaterMark: INFO_SCAN_CHUNK_BYTES }));
  } catch {
    // An unreadable info.json is not a folder index failure: the video is
    // still indexed from its head, it just reports no comments and no
    // description.
    return { hasComments: false, hasDescription: false };
  }
}

/** Whether this stem has a thumbnail on disk, by the rule the search index uses */
function hasThumbnailOf(baseName: string, files: Set<string>): boolean {
  return findThumbnailFile(baseName, files) !== undefined;
}

/** Everything the index records about the files of one video, whose info.json the caller has just statted */
async function collectEntryFiles(
  folderPath: string,
  baseName: string,
  files: Set<string>,
  videoFile: string,
  infoStats: Stats,
): Promise<EntryFiles> {
  const infoPath = path.join(folderPath, `${baseName}${INFO_SUFFIX}`);
  const [videoStats, extras] = await Promise.all([
    statOrNull(path.join(folderPath, videoFile)),
    readInfoExtras(infoPath),
  ]);
  return {
    videoFile,
    subtitleLangs: subtitleLangsOf(baseName, files),
    hasComments: extras.hasComments,
    hasDescription: extras.hasDescription || files.has(`${baseName}.description`),
    hasThumbnail: hasThumbnailOf(baseName, files),
    videoBytes: videoStats?.size ?? 0,
    infoBytes: infoStats.size,
  };
}

/**
 * The video file of a stem, or undefined when the folder holds none. Exported
 * because "did this download produce its media" is asked outside this module
 * too: the queue checks it after every successful exit, where `-i` hides a
 * download that wrote only sidecars.
 */
export function findVideoFile(baseName: string, files: Set<string>): string | undefined {
  for (const ext of VIDEO_EXTENSIONS) {
    const candidate = `${baseName}${ext}`;
    if (files.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function listVisibleFiles(folderPath: string): Promise<Set<string>> {
  const files = await sharedListVisibleFiles(folderPath);
  return new Set(files);
}

/** fs.stat result, or null when the file vanished mid-scan */
async function statOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

/**
 * One entry as the index file carries it, kept only when it is shaped like an
 * entry we wrote and its `baseName` is a single path segment. The stem later
 * reaches yt-dlp's `-o` template, so a poisoned one is dropped here, where the
 * file is read, instead of travelling any further.
 *
 * The per-file fields fall back to their empty values instead of dropping the
 * entry: a file written by a build that recorded fewer facts still describes a
 * downloaded video, and losing it would report the video as missing.
 */
function parseIndexEntry(value: unknown): FolderIndexEntry | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const { baseName, videoFile, infoMtime } = record;
  if (typeof baseName !== 'string' || !isSafeVideoStem(baseName)) {
    return null;
  }
  if (typeof videoFile !== 'string' || typeof infoMtime !== 'string') {
    return null;
  }
  return {
    baseName,
    videoFile,
    infoMtime,
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    subtitleLangs: Array.isArray(record.subtitleLangs)
      ? record.subtitleLangs.filter((lang): lang is string => typeof lang === 'string')
      : [],
    hasComments: record.hasComments === true,
    hasDescription: record.hasDescription === true,
    hasThumbnail: record.hasThumbnail === true,
    videoBytes: readSize(record.videoBytes),
    infoBytes: readSize(record.infoBytes),
  };
}

/** A byte count from the index file, or 0 when the value is not a usable number */
function readSize(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The stored index, with every entry that cannot be used left out */
function toFolderIndex(parsed: unknown): { index: FolderIndex; dropped: number } | null {
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    parsed.version !== INDEX_VERSION ||
    !('entries' in parsed) ||
    typeof parsed.entries !== 'object' ||
    parsed.entries === null
  ) {
    return null;
  }
  const builtAt = 'builtAt' in parsed && typeof parsed.builtAt === 'string' ? parsed.builtAt : '';
  const entries: Record<string, FolderIndexEntry> = {};
  let dropped = 0;
  for (const [id, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
    const entry = parseIndexEntry(value);
    if (entry === null) {
      dropped += 1;
      continue;
    }
    entries[id] = entry;
  }
  return { index: { version: INDEX_VERSION, builtAt, entries }, dropped };
}

async function readIndexFile(folderPath: string): Promise<FolderIndex | null> {
  try {
    const raw = await fs.readFile(path.join(folderPath, INDEX_FILE), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    const result = toFolderIndex(parsed);
    if (result === null) {
      return null;
    }
    if (result.dropped > 0) {
      // One line per read, naming the file: a folder whose index carries
      // poisoned stems is worth a look, but a rebuild can fix it and the rest
      // of the entries stay usable.
      logger.warn(
        `Folder index at ${path.join(folderPath, INDEX_FILE)} dropped ${result.dropped} entry(ies) whose baseName is not a single path segment`,
      );
    }
    return result.index;
  } catch {
    return null;
  }
}

async function saveIndex(folderPath: string, index: FolderIndex): Promise<void> {
  await writeJsonAtomic(folderPath, INDEX_FILE, index);
}

/**
 * The last promise of each folder's chain of index writes, by resolved folder
 * path. Every write of the index (a rebuild, the index refresh after a job, a
 * collection read that adds videos it has never seen) reads or lists the
 * folder and saves what it saw. Two writes at once would let the later save
 * drop what the earlier one added, so in the chain they run one after the
 * other. A folder leaves the map once its chain is idle.
 */
const writeChains = new Map<string, Promise<void>>();

/**
 * Run an index write of the folder once the writes queued before it have
 * finished, failed ones included. A write must not call an exported function
 * of this module that loads or saves the index of the same folder: it would
 * wait for itself. That includes the readers. loadIndex, and
 * getDownloadStatuses and findEntryByVideoId through it, queue a rebuild in
 * the chain whenever the index is missing, corrupt or outdated, so such a
 * deadlock would only show on a folder in that state. Inside the chain, read
 * with readIndexFile and rebuild with scanAndSave.
 */
function inWriteChain<T>(folderPath: string, write: () => Promise<T>): Promise<T> {
  const key = path.resolve(folderPath);
  const run = (writeChains.get(key) ?? Promise.resolve()).then(write);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(key, tail);
  void tail.then(() => {
    if (writeChains.get(key) === tail) {
      writeChains.delete(key);
    }
  });
  return run;
}

/**
 * Read ids recorded in yt-dlp's archive.txt (`<extractor> <id>` per line).
 */
export async function readArchiveIds(folderPath: string): Promise<Set<string>> {
  try {
    const raw = await fs.readFile(path.join(folderPath, ARCHIVE_FILE), 'utf-8');
    const ids = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      const [, id] = line.trim().split(/\s+/);
      if (id) {
        ids.add(id);
      }
    }
    return ids;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Set();
    }
    throw error;
  }
}

/**
 * Append ids to archive.txt that are not there yet (yt-dlp usually appends
 * itself during a download; this covers rebuilt indexes and edge cases).
 */
async function ensureArchiveHas(folderPath: string, ids: string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const existing = await readArchiveIds(folderPath);
  const missing = ids.filter((id) => !existing.has(id));
  if (missing.length === 0) {
    return;
  }
  const lines = missing.map((id) => `youtube ${id}`).join('\n');
  const archivePath = path.join(folderPath, ARCHIVE_FILE);
  const prefix = existing.size > 0 ? await needsLeadingNewline(archivePath) : '';
  await fs.appendFile(archivePath, `${prefix}${lines}\n`, 'utf-8');
}

async function needsLeadingNewline(filePath: string): Promise<string> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return raw.length > 0 && !raw.endsWith('\n') ? '\n' : '';
  } catch {
    return '';
  }
}

/**
 * Scan the folder from scratch: every `.info.json` that has a matching video
 * file becomes an entry. Writes the index, and adds every video it found to
 * archive.txt.
 *
 * It never removes a line from archive.txt. A rebuild can start without
 * anyone asking for it, from any GET that finds the index missing or
 * outdated, and what it cannot read is not necessarily gone: a .webm, a video
 * downloaded without its info.json, a line another extractor wrote, or a
 * whole folder on a drive that is not mounted. Rewriting archive.txt from
 * such a scan dropped those lines silently, and the next channel download
 * fetched those videos again. Removing lines is the job of the reconcile
 * endpoint (archive.ts), which refuses to run on a folder that looks like an
 * unmounted drive, and reports what it changed.
 *
 * The scan runs in the folder's write chain, after the writes queued before it.
 */
export async function rebuildIndex(folderPath: string): Promise<FolderIndex> {
  return inWriteChain(folderPath, () => scanAndSave(folderPath));
}

/** The rebuild itself, for a caller already running in the folder's write chain */
async function scanAndSave(folderPath: string): Promise<FolderIndex> {
  const files = await listVisibleFiles(folderPath);
  const entries: Record<string, FolderIndexEntry> = {};

  const infoFiles = [...files].filter((file) => file.endsWith(INFO_SUFFIX));
  // Every info.json costs a read of its head for the id, a stat and a scan up
  // to its first comment, all limited by disk reads; a small pool finishes
  // the folder scan several times faster than one by one.
  await runPool(infoFiles, INDEX_REBUILD_CONCURRENCY, async (file) => {
    const baseName = file.slice(0, -INFO_SUFFIX.length);
    const videoFile = findVideoFile(baseName, files);
    if (!videoFile) {
      return;
    }
    const infoPath = path.join(folderPath, file);
    try {
      const head = await readVideoHead(infoPath);
      if (!head) {
        return;
      }
      const stats = await fs.stat(infoPath);
      const entryFiles = await collectEntryFiles(folderPath, baseName, files, videoFile, stats);
      entries[head.id] = toIndexEntry(head, baseName, entryFiles, stats.mtime);
    } catch (error) {
      logger.error(`folderIndex: skipping ${infoPath}:`, error);
    }
  });

  const index: FolderIndex = { version: INDEX_VERSION, builtAt: new Date().toISOString(), entries };
  await saveIndex(folderPath, index);
  await ensureArchiveHas(folderPath, Object.keys(entries).sort());
  return index;
}

/** Readers that find no usable index share one rebuild per folder */
const readerRebuilds = createSingleFlight<string, FolderIndex>();

/**
 * Load the index, rebuilding it when missing or unreadable.
 *
 * Readers that arrive here at the same time (two tabs, or a page and the
 * library frame behind it) share one scan. That saves the scans, and it
 * keeps archive.txt from getting the same lines appended once per reader.
 * Only readers share: the index refresh after a job and the rebuild endpoint
 * run their own scan, so a job never reuses a scan that listed the folder
 * before the job's files were written.
 *
 * The readers' rebuild runs in the folder's write chain and reads the index
 * again first. Readers that found no index while a write was running
 * therefore take what that write saved instead of scanning the folder a
 * second time.
 */
export async function loadIndex(folderPath: string): Promise<FolderIndex> {
  const existing = await readIndexFile(folderPath);
  if (existing) {
    return existing;
  }
  return readerRebuilds.run(path.resolve(folderPath), () =>
    inWriteChain(folderPath, async () => (await readIndexFile(folderPath)) ?? scanAndSave(folderPath)),
  );
}

export interface RefreshResult {
  index: FolderIndex;
  /** ids whose entries were added or updated */
  changed: string[];
  /** ids whose files vanished from disk (dropped from the index) */
  removed: string[];
}

/**
 * Incremental refresh after a yt-dlp run: only `.info.json` files modified at
 * or after `sinceMs` are inspected. Falls back to a full rebuild when the
 * index does not exist yet.
 *
 * Videos deleted from disk are dropped from the index, so they stop showing
 * as "downloaded". The sweep only runs when at least one info.json is
 * visible: an unmounted removable drive makes the folder look empty, and a
 * mass-wipe of the index would be worse than stale entries.
 */
export async function refreshIndex(
  folderPath: string,
  sinceMs: number,
  alsoBaseNames: readonly string[] = [],
): Promise<RefreshResult> {
  // A small tolerance covers filesystems with coarse mtime resolution (exFAT: 2 s)
  const threshold = sinceMs - 2000;
  // These stems are re-read whatever their mtime: a repair of missing sidecar
  // files keeps the info.json it found (--no-overwrites), so the subtitle it
  // fetched changes no info.json mtime
  const also = new Set(alsoBaseNames);
  return refreshEntries(folderPath, () => (baseName, mtimeMs) => mtimeMs >= threshold || also.has(baseName));
}

/**
 * Add the videos the index has never seen, whatever their mtime. Downloads
 * made outside the queue (yt-dlp in a terminal) never trigger the post-job
 * refresh, and files moved in from another folder keep mtimes older than the
 * index, so refreshIndex would skip both. Same sweep and fallback as there.
 */
export async function indexUntrackedVideos(folderPath: string): Promise<RefreshResult> {
  return refreshEntries(folderPath, (index) => {
    const tracked = new Set(Object.values(index.entries).map((entry) => entry.baseName));
    return (baseName) => !tracked.has(baseName);
  });
}

/** Decides whether an info.json (by file stem and mtime) is re-read into the index */
type EntryFilter = (baseName: string, mtimeMs: number) => boolean;

/** A read, change and save of the index, in the folder's write chain so no other write happens in between */
function refreshEntries(folderPath: string, filterFor: (index: FolderIndex) => EntryFilter): Promise<RefreshResult> {
  return inWriteChain(folderPath, () => applyRefresh(folderPath, filterFor));
}

async function applyRefresh(
  folderPath: string,
  filterFor: (index: FolderIndex) => EntryFilter,
): Promise<RefreshResult> {
  const existing = await readIndexFile(folderPath);
  if (!existing) {
    const index = await scanAndSave(folderPath);
    return { index, changed: Object.keys(index.entries), removed: [] };
  }

  const files = await listVisibleFiles(folderPath);
  const changed = await collectChangedEntries(folderPath, files, existing, filterFor(existing));

  const removed = sweepDeletedEntries(existing, files);
  if (removed.length > 0) {
    logger.info(`folderIndex: dropped ${removed.length} videos deleted from disk in ${folderPath}`);
  }

  if (changed.length > 0 || removed.length > 0) {
    await saveIndex(folderPath, existing);
    await ensureArchiveHas(folderPath, changed);
  }
  return { index: existing, changed, removed };
}

/** Re-read the info.json files the filter selects and update the index in place */
async function collectChangedEntries(
  folderPath: string,
  files: Set<string>,
  existing: FolderIndex,
  isChanged: EntryFilter,
): Promise<string[]> {
  const changed: string[] = [];
  for (const file of files) {
    if (!file.endsWith(INFO_SUFFIX)) {
      continue;
    }
    const infoPath = path.join(folderPath, file);
    const baseName = file.slice(0, -INFO_SUFFIX.length);
    const stats = await statOrNull(infoPath);
    if (!stats || !isChanged(baseName, stats.mtimeMs)) {
      continue;
    }
    const videoFile = findVideoFile(baseName, files);
    if (!videoFile) {
      continue;
    }
    try {
      const head = await readVideoHead(infoPath);
      if (!head) {
        continue;
      }
      // The sidecars of a video change with its download, so the per-file facts
      // are re-read whenever the info.json is: a subtitle fetched by a repair
      // job has to show up without a full rebuild.
      const entryFiles = await collectEntryFiles(folderPath, baseName, files, videoFile, stats);
      existing.entries[head.id] = toIndexEntry(head, baseName, entryFiles, stats.mtime);
      changed.push(head.id);
    } catch (error) {
      logger.error(`folderIndex: skipping ${infoPath}:`, error);
    }
  }
  return changed;
}

/** Drop index entries whose info.json is gone (kept safe against unmounted drives) */
function sweepDeletedEntries(index: FolderIndex, files: Set<string>): string[] {
  let infoCount = 0;
  for (const file of files) {
    if (file.endsWith(INFO_SUFFIX)) {
      infoCount += 1;
    }
  }
  if (infoCount === 0) {
    return []; // empty folder: probably an unmounted drive — never mass-wipe
  }
  const removed: string[] = [];
  for (const [id, entry] of Object.entries(index.entries)) {
    if (!files.has(`${entry.baseName}${INFO_SUFFIX}`)) {
      delete index.entries[id];
      removed.push(id);
    }
  }
  return removed;
}

/**
 * Download status map for the UI, derived from the index.
 */
export async function getDownloadStatuses(folderPath: string): Promise<DownloadStatuses> {
  const index = await loadIndex(folderPath);
  const downloadStatuses: Record<string, boolean> = {};
  const lastUpdatedDates: Record<string, string> = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    downloadStatuses[id] = true;
    lastUpdatedDates[id] = entry.infoMtime;
  }
  return { downloadStatuses, lastUpdatedDates };
}

export async function findEntryByVideoId(folderPath: string, videoId: string): Promise<FolderIndexEntry | null> {
  const index = await loadIndex(folderPath);
  return index.entries[videoId] ?? null;
}
