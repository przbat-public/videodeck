import { createHash } from 'node:crypto';
import type { estypes } from '@elastic/elasticsearch';
import type { RecreateIndicesStatus } from '@videodeck/shared/api';
import { z } from 'zod';
import { getVideosFolderPaths } from '../../config';
import { logger } from '../../utils/logger';
import { describeError, LogThrottle } from '../../utils/logThrottle';
import { runPool } from '../../utils/runPool';
import { isElasticsearchUnavailable } from '../elasticsearchErrors';
import { getElasticsearchClient, getProbeClient, noteElasticsearchUnavailable } from './connection';

/**
 * Index layout
 *
 * Every folder is searched through an alias `videos_<hash>` that points at
 * exactly one physical index `videos_<hash>_<timestamp>`. A reindex writes
 * into a brand-new physical index and swaps the alias atomically when it is
 * done, so search keeps working during the (long) scan and a crash half-way
 * leaves the previous index untouched.
 *
 * Comments are stored as one `commentsText` field for full-text search only;
 * the comment tree is read from `.info.json` on demand by the details endpoint.
 */

const INDEX_PREFIX = 'videos';

/**
 * Alias name for a folder (stable, derived from the folder path)
 */
export function getIndexNameFromFolderPath(folderPath: string): string {
  const hash = createHash('sha256').update(folderPath).digest('hex').substring(0, 16);
  return `${INDEX_PREFIX}_${hash}`;
}

/**
 * Name for a new physical index behind the folder alias
 */
export function buildIndexVersionName(folderPath: string, now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 17);
  return `${getIndexNameFromFolderPath(folderPath)}_${stamp}`;
}

/**
 * Text analysis for search: diacritics folding, so `srodek` finds `środek`
 * and `ŚRODEK` without the user typing diacritics, and English possessives
 * cut back to their word, so `world` finds "World's". The standard tokenizer
 * keeps world's as one token, two edits away from `world`, while fuzzy
 * matching (fuzziness AUTO) allows a five-letter word only one edit. Polish
 * stemming/stopwords would need the `analysis-stempel` plugin (not in the
 * stock docker image), so this analyzer sticks to built-in components only;
 * an index keeps the analysis chain (tokenizer and filters) it was created
 * with until the next full reindex.
 */
const SEARCH_ANALYZER = 'polish_folded';

/**
 * The English possessive stemmer of Lucene (the search library inside
 * Elasticsearch): strips a trailing 's, written with ', ’ or ＇. It runs after
 * asciifolding, which turns ‘ into ', so all four apostrophes reach it in a
 * form it knows. U+02BC (modifier letter apostrophe) is not among them:
 * neither filter maps it, and it is rare in titles.
 */
const POSSESSIVE_FILTER = 'english_possessive';

/**
 * The version of the rules a new index is built under, stored in its
 * mapping's `_meta`. The rules cover the analysis chain, the field types and
 * what a folder scan writes into the index. Any change that an existing index
 * only gets by being rebuilt raises this number, because a reindex with
 * `onlyMissing` and a disk swap both keep the index a folder already has, and
 * the same analyzer name can stand for a different chain. An index without
 * the stamp was built before version 1.
 */
const INDEX_ANALYSIS_VERSION = 1;

/** What the current version brings over the one before, for the boot warning */
const INDEX_ANALYSIS_CHANGES =
  'long view counts, English possessives cut to their word, auto-captions read once per line, ' +
  'videos without a thumbnail, capped comment text, info.json files too large to read as one string indexed ' +
  'by their id and title, and no subtitles taken from another video whose file name extends this one';

const INDEX_MAPPINGS = {
  _meta: { analysis_version: INDEX_ANALYSIS_VERSION },
  properties: {
    // Exact lookups only (getVideoByBaseName); the file name is no search field
    baseName: { type: 'keyword' },
    videoId: { type: 'keyword' },
    title: {
      type: 'text',
      analyzer: SEARCH_ANALYZER,
      fields: {
        keyword: { type: 'keyword' },
      },
    },
    description: {
      type: 'text',
      analyzer: SEARCH_ANALYZER,
    },
    videoPath: { type: 'keyword' },
    thumbnailPath: { type: 'keyword' },
    subtitlePath: { type: 'keyword' },
    folderPath: { type: 'keyword' },
    uploadDate: { type: 'keyword' },
    // Past int32: the biggest music videos have more than three billion views,
    // which an integer field refused. Likes stay far below that.
    viewCount: { type: 'long' },
    likeCount: { type: 'integer' },
    channelName: {
      type: 'text',
      fields: {
        keyword: { type: 'keyword' },
      },
    },
    commentsText: {
      type: 'text',
      analyzer: SEARCH_ANALYZER,
    },
    transcriptText: {
      type: 'text',
      analyzer: SEARCH_ANALYZER,
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Index versions and aliases
// ---------------------------------------------------------------------------

/**
 * Create a fresh, empty physical index for the folder (not yet visible
 * through the alias). Returns its name.
 */
export async function createIndexVersion(folderPath: string): Promise<string> {
  const esClient = getElasticsearchClient();
  const indexName = buildIndexVersionName(folderPath);

  await esClient.indices.create({
    index: indexName,
    settings: {
      index: {
        number_of_replicas: 0,
      },
      analysis: {
        filter: {
          [POSSESSIVE_FILTER]: { type: 'stemmer', language: 'possessive_english' },
        },
        analyzer: {
          [SEARCH_ANALYZER]: {
            type: 'custom',
            tokenizer: 'standard',
            filter: ['lowercase', 'asciifolding', POSSESSIVE_FILTER],
          },
        },
      },
    },
    mappings: INDEX_MAPPINGS,
  });

  logger.info(`Index ${indexName} created for folder: ${folderPath}`);
  return indexName;
}

/**
 * Physical indices currently behind the folder alias (empty when none).
 */
export async function getIndexVersions(folderPath: string): Promise<string[]> {
  const esClient = getElasticsearchClient();
  const alias = getIndexNameFromFolderPath(folderPath);
  try {
    const response = await esClient.indices.getAlias({ name: alias });
    return Object.keys(response);
  } catch (error) {
    if ((error as { meta?: { statusCode?: number } }).meta?.statusCode === 404) {
      return [];
    }
    throw error;
  }
}

/**
 * Every physical index created for the folder — behind the alias or orphaned
 * by a reindex that died before promoting/discarding it.
 */
export async function listAllIndexVersions(folderPath: string): Promise<string[]> {
  const esClient = getElasticsearchClient();
  const response = await esClient.indices.get({
    index: `${getIndexNameFromFolderPath(folderPath)}_*`,
    ignore_unavailable: true,
    allow_no_indices: true,
    features: ['aliases'],
  });
  return Object.keys(response);
}

export interface CachedFolderLookup {
  /** Folders whose alias exists, so their index survives a disk swap */
  folders: Set<string>;
  /** False when the cluster could not be reached while checking */
  elasticsearchUp: boolean;
}

/** One line per window for a cluster that fails every folder check at once */
export const indexCacheLogThrottle = new LogThrottle(30_000);

/** Alias checks that run in parallel without hammering Elasticsearch */
const CACHE_CHECK_CONCURRENCY = 8;

/**
 * Whether the folder's index holds any document.
 *
 * An alias that exists but is empty is NOT a cache. That is the exact state
 * `recreateIndex` publishes, and reading it as "cached" made a reindex with
 * `onlyMissing` skip every folder and toast "nothing to do" over a library the
 * recreation had just emptied. The empty check also keeps the channel console
 * honest: a folder with nothing behind its alias is not searchable.
 */
async function hasDocuments(alias: string): Promise<boolean> {
  const response = await getProbeClient().count({ index: alias });
  return response.count > 0;
}

/**
 * Which of the given folders already have a search cache in Elasticsearch
 * (their alias exists AND its index holds documents). Aliases are named after
 * folder paths and persist in ES independently of the disks, so after a disk
 * swap this tells which of the currently mounted folders can be searched right
 * away — a reindex is only needed for the rest.
 *
 * A folder whose check fails (ES down mid-request) counts as uncached: the
 * status page should never 500 because of one hiccup.
 */
export async function listCachedFolders(folderPaths: string[]): Promise<CachedFolderLookup> {
  const folders = new Set<string>();
  let unavailable = 0;
  await runPool(folderPaths, CACHE_CHECK_CONCURRENCY, async (folderPath) => {
    const alias = getIndexNameFromFolderPath(folderPath);
    try {
      const exists = await getProbeClient().indices.existsAlias({ name: alias });
      if (exists && (await hasDocuments(alias))) {
        folders.add(folderPath);
      }
    } catch (error) {
      if (isElasticsearchUnavailable(error)) {
        // Every folder fails at once when the cluster is gone: count them and
        // say it once, instead of one warning per folder
        unavailable += 1;
        noteElasticsearchUnavailable();
        return;
      }
      logger.warn(
        `Cannot check the index cache of ${folderPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
  if (unavailable > 0 && indexCacheLogThrottle.shouldLog()) {
    logger.warn(
      `Cannot check the index cache of ${unavailable} folder(s): Elasticsearch is not reachable (further failures log once per 30s)`,
    );
  }
  return { folders, elasticsearchUp: unavailable === 0 };
}

// ---------------------------------------------------------------------------
// Write blocks
// ---------------------------------------------------------------------------

/** What the cluster's blocks say about writes into the library's indices */
export type ElasticsearchWrites = 'accepted' | 'refused' | 'unknown';

/** One block as the cluster state lists it: the operations it stops are what the check reads */
const ClusterBlockSchema = z.object({ levels: z.array(z.string()) });

/** GET /_cluster/state/blocks: the blocks on the whole cluster, and those per index */
const ClusterBlocksSchema = z.object({
  blocks: z
    .object({
      global: z.record(z.string(), ClusterBlockSchema).optional(),
      indices: z.record(z.string(), z.record(z.string(), ClusterBlockSchema)).optional(),
    })
    .optional(),
});

/** At most one log line per 30 seconds for a cluster whose blocks cannot be read */
export const writeBlockLogThrottle = new LogThrottle(30_000);

/** Whether one of the blocks stops writes */
function stopsWrites(blocks: Record<string, z.infer<typeof ClusterBlockSchema>> | undefined): boolean {
  return Object.values(blocks ?? {}).some((block) => block.levels.includes('write'));
}

/**
 * Whether the cluster accepts writes into the library. A ping only proves
 * that it answers. When a node's disk passes the flood-stage watermark,
 * Elasticsearch puts index.blocks.read_only_allow_delete on every index of
 * that node, and from then on search works while every write is answered
 * with HTTP 429 (Too Many Requests). A block at the write level on the
 * cluster, or on one of the library's indices, gives `refused`.
 *
 * `unknown` when the cluster does not say. Reading its state needs the
 * cluster:monitor/state privilege. The ping before it needs
 * cluster:monitor/main, and the monitor privilege grants both, so a user
 * without monitor never gets here: the ping fails and the cluster counts as
 * down. Only a role that allows the ping but not the state read gets a 403
 * on every probe; that is a deliberate setting, so it is not logged. Any
 * other failure, or an answer in a shape this code does not read, is logged
 * at most once per 30 seconds. Either way the probe never reports a block it
 * did not see.
 */
export async function checkElasticsearchWrites(): Promise<ElasticsearchWrites> {
  try {
    const { blocks } = ClusterBlocksSchema.parse(await getProbeClient().cluster.state({ metric: 'blocks' }));
    const libraryIndexBlocked = Object.entries(blocks?.indices ?? {}).some(
      ([index, indexBlocks]) => index.startsWith(`${INDEX_PREFIX}_`) && stopsWrites(indexBlocks),
    );
    return libraryIndexBlocked || stopsWrites(blocks?.global) ? 'refused' : 'accepted';
  } catch (error) {
    const statusCode = (error as { meta?: { statusCode?: unknown } } | undefined)?.meta?.statusCode;
    if (statusCode !== 403 && writeBlockLogThrottle.shouldLog()) {
      logger.warn(
        `Cannot read the write blocks of the cluster: ${describeError(error)} (further failures log once per 30s)`,
      );
    }
    return 'unknown';
  }
}

/**
 * Point the folder alias at `indexName` and drop every other physical index
 * of the folder (the previous version and any orphans). Also migrates the
 * legacy layout where a concrete index carried the alias name.
 */
export async function promoteIndexVersion(folderPath: string, indexName: string): Promise<void> {
  const esClient = getElasticsearchClient();
  const alias = getIndexNameFromFolderPath(folderPath);

  await esClient.indices.refresh({ index: indexName });

  const previous = (await getIndexVersions(folderPath)).filter((name) => name !== indexName);

  const legacyIndexExists =
    previous.length === 0 &&
    (await esClient.indices.exists({ index: alias })) &&
    !(await esClient.indices.existsAlias({ name: alias }));
  if (legacyIndexExists) {
    logger.info(`Removing legacy index ${alias} to make room for the alias`);
    await esClient.indices.delete({ index: alias });
  }

  // The stale set is computed BEFORE the swap: listing every physical version
  // is the one step here that can still fail, and failing after the swap left
  // scanFolder to discard the index the alias already pointed at, so every
  // search answered empty until a full reindex. Everything before the swap may
  // throw and leave the old index in place; everything after it is best-effort
  // cleanup that never throws.
  const stale = new Set([
    ...previous,
    ...(await listAllIndexVersions(folderPath)).filter((name) => name !== indexName),
  ]);

  await esClient.indices.updateAliases({
    actions: [...previous.map((index) => ({ remove: { index, alias } })), { add: { index: indexName, alias } }],
  });

  for (const index of stale) {
    try {
      await esClient.indices.delete({ index, ignore_unavailable: true });
      logger.info(`Index ${index} deleted`);
    } catch (error) {
      // Best-effort: an orphaned index is dead weight, never a correctness
      // problem — the next successful reindex sweeps it again.
      logger.warn(`Cannot delete stale index ${index}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  logger.info(`Alias ${alias} now points at ${indexName} for folder: ${folderPath}`);
}

/**
 * Delete a physical index that never got promoted (failed reindex).
 */
export async function discardIndexVersion(indexName: string): Promise<void> {
  const esClient = getElasticsearchClient();
  await esClient.indices.delete({ index: indexName, ignore_unavailable: true });
  logger.info(`Index ${indexName} discarded`);
}

/**
 * First-time creations in flight, per folder. Two callers that both see "no
 * alias" would each create a physical index, and the later promote deletes
 * the version the first caller is writing into: the document is then missing
 * from search until the next full reindex. Callers that arrive while a
 * creation runs share its result instead of starting a second one.
 */
const indexCreationsInFlight = new Map<string, Promise<void>>();

/**
 * Make sure the folder has a searchable (possibly empty) index behind its
 * alias. No-op when the alias already exists.
 */
export async function createIndex(folderPath: string): Promise<void> {
  const pending = indexCreationsInFlight.get(folderPath);
  if (pending) {
    return pending;
  }

  const creation = createFolderIndex(folderPath).finally(() => {
    // Only clear our own entry: a failed attempt must not be cached, and a
    // newer creation may already have replaced it.
    if (indexCreationsInFlight.get(folderPath) === creation) {
      indexCreationsInFlight.delete(folderPath);
    }
  });
  indexCreationsInFlight.set(folderPath, creation);
  return creation;
}

async function createFolderIndex(folderPath: string): Promise<void> {
  const esClient = getElasticsearchClient();
  const alias = getIndexNameFromFolderPath(folderPath);

  if (await esClient.indices.existsAlias({ name: alias })) {
    return;
  }

  const indexName = await createIndexVersion(folderPath);
  await promoteIndexVersion(folderPath, indexName);
}

export async function createAllIndices(): Promise<void> {
  for (const folderPath of getVideosFolderPaths()) {
    await createIndex(folderPath);
  }
}

/**
 * Drop the folder's alias and every physical index behind it (including a
 * legacy concrete index with the alias name).
 */
export async function deleteIndex(folderPath: string): Promise<void> {
  const esClient = getElasticsearchClient();
  const alias = getIndexNameFromFolderPath(folderPath);

  const versions = await getIndexVersions(folderPath);
  for (const index of versions) {
    await esClient.indices.delete({ index, ignore_unavailable: true });
    logger.info(`Index ${index} deleted`);
  }
  if (versions.length === 0 && (await esClient.indices.exists({ index: alias }))) {
    await esClient.indices.delete({ index: alias });
    logger.info(`Legacy index ${alias} deleted`);
  }
}

/**
 * Replace the folder's index with a fresh empty one (current mapping).
 * Documents are lost — run a reindex afterwards.
 */
export async function recreateIndex(folderPath: string): Promise<void> {
  const indexName = await createIndexVersion(folderPath);
  await promoteIndexVersion(folderPath, indexName);
  logger.info(`Index recreated for folder: ${folderPath}`);
}

export async function deleteAllIndices(): Promise<void> {
  for (const folderPath of getVideosFolderPaths()) {
    await deleteIndex(folderPath);
  }
}

export async function refreshIndex(folderPath: string): Promise<void> {
  const esClient = getElasticsearchClient();
  await esClient.indices.refresh({ index: getIndexNameFromFolderPath(folderPath) });
}

// ---------------------------------------------------------------------------
// Index recreation status (single process-wide job)
// ---------------------------------------------------------------------------

const MAX_RECREATE_STATUS_ERRORS = 20;

function idleRecreateStatus(): RecreateIndicesStatus {
  return { running: false, foldersDone: 0, foldersTotal: 0, errors: [] };
}

let recreateStatus: RecreateIndicesStatus = idleRecreateStatus();

export function getRecreateIndicesStatus(): RecreateIndicesStatus {
  return { ...recreateStatus, errors: [...recreateStatus.errors] };
}

export function isRecreateIndicesRunning(): boolean {
  return recreateStatus.running;
}

/**
 * Replace every folder's Elasticsearch index with a fresh empty one (current
 * mapping). Documents are lost — run a reindex afterwards. Per-folder failures
 * are recorded in the process-wide status (visible via
 * `getRecreateIndicesStatus()`) and do not stop the remaining folders.
 */
export async function recreateAllIndices(): Promise<void> {
  if (recreateStatus.running) {
    throw new Error('Index recreation is already running');
  }
  const folderPaths = getVideosFolderPaths();
  recreateStatus = {
    ...idleRecreateStatus(),
    running: true,
    startedAt: new Date().toISOString(),
    foldersTotal: folderPaths.length,
  };
  try {
    for (const folderPath of folderPaths) {
      try {
        await recreateIndex(folderPath);
      } catch (error) {
        const message = `Folder ${folderPath}: ${error instanceof Error ? error.message : String(error)}`;
        recreateStatus.lastError = message;
        if (recreateStatus.errors.length < MAX_RECREATE_STATUS_ERRORS) {
          recreateStatus.errors.push(message);
        }
      }
      recreateStatus.foldersDone += 1;
    }
  } finally {
    recreateStatus.running = false;
    recreateStatus.finishedAt = new Date().toISOString();
  }
}

/**
 * When this module loaded, which is the boot: `index.ts` pulls the
 * Elasticsearch services in before it listens, so every index created after
 * this point belongs to work this process started.
 */
const PROCESS_STARTED_AT_MS = Date.now();

/**
 * Creation time of a versioned index, read from the stamp
 * `buildIndexVersionName` appends, or null for a name this build did not write.
 */
export function indexCreationTimeMs(indexName: string): number | null {
  const stamp = indexName.slice(indexName.lastIndexOf('_') + 1);
  const match = stamp.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})$/);
  if (match === null) {
    return null;
  }
  const [, year, month, day, hour, minute, second, millisecond] = match.map(Number);
  return Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, second ?? 0, millisecond ?? 0);
}

/**
 * Whether the index was born after this process started. Such an index is not
 * behind an alias yet because the reindex writing into it has not finished, so
 * it is work in progress, never an orphan of a crashed run.
 */
function isIndexFromThisRun(indexName: string): boolean {
  const created = indexCreationTimeMs(indexName);
  return created !== null && created >= PROCESS_STARTED_AT_MS;
}

/**
 * Delete physical index versions that are not behind their folder alias —
 * orphans left by a reindex that crashed mid-way (cleanup normally lives in
 * promoteIndexVersion). Runs at startup; failures are logged, never thrown,
 * because ES may simply be down at boot.
 *
 * Indices this process created are skipped: the sweep runs right after the port
 * opens, so a reindex that a first request already triggered is building one,
 * and deleting it would fail that reindex and leave stale search results.
 */
export async function sweepOrphanIndexVersions(folderPaths: string[] = getVideosFolderPaths()): Promise<void> {
  for (const folderPath of folderPaths) {
    try {
      const aliasTargets = new Set(await getIndexVersions(folderPath));
      const all = await listAllIndexVersions(folderPath);
      for (const index of all) {
        if (aliasTargets.has(index) || isIndexFromThisRun(index)) {
          continue;
        }
        await deleteIndexBestEffort(index);
      }
    } catch (error) {
      logger.warn(`Cannot sweep orphans of ${folderPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Delete an orphan index, logging either way — cleanup must never throw */
async function deleteIndexBestEffort(index: string): Promise<void> {
  try {
    await getElasticsearchClient().indices.delete({ index, ignore_unavailable: true });
    logger.info(`Swept orphan index ${index}`);
  } catch (error) {
    logger.warn(`Cannot delete orphan index ${index}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The analysis version an index mapping carries, 0 for one built before the stamp existed */
function analysisVersionOf(mappings: estypes.MappingTypeMapping | undefined): number {
  const stamped = (mappings?._meta as { analysis_version?: unknown } | undefined)?.analysis_version;
  return typeof stamped === 'number' ? stamped : 0;
}

/**
 * How an index built under older rules differs from a new one, one reason
 * per difference; empty for an index built under the current rules. The
 * version number covers every such change; the properties checked in
 * addition say what an old index gets wrong today.
 */
function legacyMappingReasons(mappings: estypes.MappingTypeMapping | undefined): string[] {
  const properties = mappings?.properties ?? {};
  const analyzer = (properties.title as { analyzer?: string } | undefined)?.analyzer;
  const version = analysisVersionOf(mappings);
  const reasons: string[] = [];
  if (version < INDEX_ANALYSIS_VERSION) {
    reasons.push(`analysis version ${version}, before ${INDEX_ANALYSIS_VERSION} brought ${INDEX_ANALYSIS_CHANGES}`);
  }
  if (analyzer !== undefined && analyzer !== SEARCH_ANALYZER) {
    reasons.push(`title uses the "${analyzer}" analyzer, not "${SEARCH_ANALYZER}"`);
  }
  if (properties.viewCount?.type === 'integer') {
    reasons.push('viewCount as integer refuses every video past 2,147,483,647 views');
  }
  return reasons;
}

/**
 * Log a warning for every folder whose index was built under older rules. A
 * reindex with `onlyMissing` skips such a folder and a disk swap brings its
 * index back as it was, so the old behavior stays until a full reindex. A
 * folder with no index yet gets nothing: its first reindex builds a current one.
 */
export async function warnOnLegacyMappings(folderPaths: string[] = getVideosFolderPaths()): Promise<void> {
  for (const folderPath of folderPaths) {
    try {
      const alias = getIndexNameFromFolderPath(folderPath);
      const mapping = await getProbeClient().indices.getMapping({ index: alias, ignore_unavailable: true });
      const indexMapping = mapping[Object.keys(mapping)[0] ?? ''];
      const reasons = indexMapping === undefined ? [] : legacyMappingReasons(indexMapping.mappings);
      if (reasons.length > 0) {
        logger.warn(
          `Folder ${folderPath}: its index predates the current mapping (${reasons.join('; ')}). ` +
            'Run a full reindex: POST /api/videos/refreshCache without onlyMissing',
        );
      }
    } catch {
      // Elasticsearch down at boot: the warning is cosmetic, nothing to do here
    }
  }
}
