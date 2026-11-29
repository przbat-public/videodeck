import type { CategoriesResponse, ChannelsResponse, SearchResponse } from '@videodeck/shared/api';
import type { SearchOptions } from '../../services/elasticsearchService';
import { listChannelsByFolder, SEARCH_DEFAULT_LIMIT } from '../../services/elasticsearchService';
import { getFolderPathsForCategory, listCategories, listChannelFolders } from '../../services/folderConfig';
import { getVideos } from '../../services/videoScanner';
import { stripUndefined } from '../../utils/objectUtils';
import type { NoParams, RouteHandler } from '../http';
import { readString } from '../http';
import { parseNonNegativeInt, parseOffset, parseSortOption } from './helpers';

/**
 * The search endpoint and the two facet lists the search UI filters by.
 *
 * Categories come from the folder config service, which caches them for a few
 * seconds and drops that cache on a config write; channel names come from
 * Elasticsearch, and the route joins the two so the channel filter can group
 * its options by category. Both are read per request, so no copy lives here.
 */

// GET /api/videos/search?q={query}&sort={sortOption}&category={category}&offset=&limit=
// The category is read from each folder's config.json and narrows the search
// to that category's folders; an unknown category matches no folder at all.
export const search: RouteHandler<NoParams, SearchResponse> = async (req, res) => {
  // A new phrase aborts the browser's previous fetch, and the search behind it
  // should stop too. The response's 'close' event marks the moment the client
  // left; the request's 'close' event fires as soon as its body has been read,
  // so it cannot tell. The listener is registered before the first await, so a
  // client that leaves during the category lookup is noticed as well.
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      clientGone.abort();
    }
  });

  const query = readString(req.query.q);
  const sort = parseSortOption(req.query.sort, query);
  const category = readString(req.query.category)?.trim();
  const offset = parseOffset(readString(req.query.offset));
  const limit = parseNonNegativeInt(readString(req.query.limit), SEARCH_DEFAULT_LIMIT);
  const channel = readString(req.query.channel)?.trim() || undefined;

  try {
    const folderPaths = category ? await getFolderPathsForCategory(category) : undefined;
    const options = stripUndefined<SearchOptions>({ offset, limit, channel, signal: clientGone.signal });
    const { videos, total: totalCount } = await getVideos(query, sort, folderPaths, options);
    res.json({ videos, totalCount });
  } catch (error) {
    // Nobody is left to answer. The Elasticsearch client's RequestAbortedError
    // also looks like an unreachable cluster: passed on to the error handler,
    // it would mark Elasticsearch as down, and every reader's next search
    // would be refused for five seconds (FAIL_FAST_WINDOW_MS in connection.ts)
    if (clientGone.signal.aborted) {
      return;
    }
    throw error;
  }
};

// GET /api/videos/categories
export const getCategories: RouteHandler<NoParams, CategoriesResponse> = async (_req, res) => {
  res.json({ categories: await listCategories() });
};

// GET /api/videos/channels - the channels the filter offers, the category of
// each one's folder, and the channel of every folder for the console's search
// link. A folder of single downloads gathers channels from all over YouTube,
// so it feeds the console map but not the filter list.
export const getChannelNames: RouteHandler<NoParams, ChannelsResponse> = async (_req, res) => {
  const [channelsByFolder, channelFolders] = await Promise.all([listChannelsByFolder(), listChannelFolders()]);
  const categoryByFolder = new Map(channelFolders.map((folder) => [folder.folderPath, folder.category]));

  const channels = new Set<string>();
  const channelCategories: Record<string, string> = {};
  const folders: Record<string, string> = {};
  for (const [folderPath, names] of Object.entries(channelsByFolder)) {
    const [mostFrequent] = names;
    if (mostFrequent === undefined) {
      continue;
    }
    folders[folderPath] = mostFrequent;
    if (!categoryByFolder.has(folderPath)) {
      continue;
    }
    const category = categoryByFolder.get(folderPath);
    for (const name of names) {
      channels.add(name);
      if (category !== undefined) {
        channelCategories[name] = category;
      }
    }
  }

  res.json({
    channels: [...channels].sort((a, b) => a.localeCompare(b)),
    folders,
    channelCategories,
  });
};
