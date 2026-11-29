import type { SortOption } from './api';

/**
 * The sort a search takes when nobody picked one, shared by the client's URL
 * state and the server's request parsing so the two cannot drift apart.
 *
 * A typed phrase sorts by relevance. Sorting newest first instead put a newer
 * video that shared one common word with the phrase, somewhere in its
 * comments, above the video whose title the phrase named. Without a phrase
 * every video matches equally, and the library lists the newest first.
 */
export function defaultSortFor(query: string | undefined): SortOption {
  return (query ?? '').trim().length > 0 ? 'relevance' : 'date-desc';
}
