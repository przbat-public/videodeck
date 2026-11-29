import { renderHook, waitFor } from '@testing-library/react';
import type { VideoListItem } from '@videodeck/shared/api';
import { SEARCH_DEFAULT_PAGE_SIZE, SEARCH_MAX_RESULT_WINDOW } from '@videodeck/shared/schemas';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockResponse } from '../test/fetchMock';
import { installFetchMock, jsonResponse } from '../test/fetchMock';
import { toast } from '../test/toastMock';
import type { SearchState } from '../utils/searchUrlState';
import { useVideoSearch } from './useVideoSearch';

const fetchMock = installFetchMock();

/** Rows the results window keeps, whatever the number of pages loaded */
const WINDOW_ROWS = 2 * SEARCH_DEFAULT_PAGE_SIZE;

const video = (baseName: string): VideoListItem => ({
  baseName,
  title: `Title ${baseName}`,
  description: 'Description',
  videoPath: `${baseName}.mp4`,
  thumbnailPath: `${baseName}.webp`,
  folderPath: '/videos',
  comments: [],
});

/** A page of `count` rows starting at `start`, each named after its position */
const page = (start: number, count: number = SEARCH_DEFAULT_PAGE_SIZE): VideoListItem[] =>
  Array.from({ length: count }, (_, index) => video(`v${start + index}`));

/** The offset of a search URL */
const offsetOf = (url: string): number => Number(new URL(url, 'http://localhost').searchParams.get('offset'));

/**
 * Answer every page with the rows at the offset it asks for, so a wrong
 * offset shows up as the wrong rows rather than a guess. Returns the offsets
 * the hook asked for, oldest first.
 */
function servePages(totalCount: number): number[] {
  const offsets: number[] = [];
  fetchMock.mockImplementation(async (url: string) => {
    const offset = offsetOf(url);
    offsets.push(offset);
    return jsonResponse({
      videos: page(offset, Math.max(0, Math.min(SEARCH_DEFAULT_PAGE_SIZE, totalCount - offset))),
      totalCount,
    });
  });
  return offsets;
}

const state = (overrides: Partial<SearchState> = {}): SearchState => ({
  query: '',
  sort: 'date-desc',
  category: '',
  channel: '',
  ...overrides,
});

/** A response the test resolves by hand, to control the order replies arrive in */
function deferred(): { promise: Promise<MockResponse>; resolve: (body: unknown) => void } {
  let resolve!: (body: unknown) => void;
  const promise = new Promise<MockResponse>((res) => {
    resolve = (body) => res(jsonResponse(body));
  });
  return { promise, resolve };
}

describe('useVideoSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockClear();
  });

  it('starts idle and fetches nothing until asked', () => {
    const { result } = renderHook(() => useVideoSearch());

    expect(result.current).toMatchObject({
      videos: [],
      totalCount: 0,
      loading: false,
      error: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('request URL', () => {
    it.each<[string, SearchState, string]>([
      ['the defaults', state(), '/api/videos/search?offset=0&limit=100'],
      ['a query', state({ query: 'drone', sort: 'relevance' }), '/api/videos/search?q=drone&offset=0&limit=100'],
      [
        'a query sorted newest first, which a phrase does not default to',
        state({ query: 'drone', sort: 'date-desc' }),
        '/api/videos/search?q=drone&sort=date-desc&offset=0&limit=100',
      ],
      ['a sort', state({ sort: 'views-desc' }), '/api/videos/search?sort=views-desc&offset=0&limit=100'],
      ['a category', state({ category: 'fpv' }), '/api/videos/search?category=fpv&offset=0&limit=100'],
      [
        'everything at once',
        state({ query: 'drone motor', sort: 'likes-asc', category: 'fpv' }),
        '/api/videos/search?q=drone+motor&sort=likes-asc&category=fpv&offset=0&limit=100',
      ],
      [
        'whitespace-padded values (trimmed)',
        state({ query: '  drone ', sort: 'relevance', category: ' fpv ' }),
        '/api/videos/search?q=drone&category=fpv&offset=0&limit=100',
      ],
      [
        'whitespace-only values (dropped)',
        state({ query: '   ', category: '  ' }),
        '/api/videos/search?offset=0&limit=100',
      ],
    ])('encodes %s', async (_label, input, expectedUrl) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ videos: [], totalCount: 0 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(input));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(expectedUrl, { signal: expect.any(AbortSignal) });
    });
  });

  it('exposes the videos and the total, with loading toggled around the request', async () => {
    const reply = deferred();
    fetchMock.mockReturnValueOnce(reply.promise);
    const { result } = renderHook(() => useVideoSearch());

    let pending: Promise<void>;
    act(() => {
      pending = result.current.search(state({ query: 'drone' }));
    });
    expect(result.current.loading).toBe(true);

    reply.resolve({ videos: [video('a'), video('b')], totalCount: 42 });
    await act(() => pending);

    expect(result.current).toMatchObject({
      videos: [video('a'), video('b')],
      totalCount: 42,
      loading: false,
      error: null,
    });
  });

  it('tolerates a response without videos or a total', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    const { result } = renderHook(() => useVideoSearch());

    await act(() => result.current.search(state()));

    expect(result.current).toMatchObject({ videos: [], totalCount: 0, loading: false });
  });

  describe('loadMore', () => {
    it('reports an appended page as loadingMore, never as a fresh load', async () => {
      const secondPage = deferred();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
        .mockReturnValueOnce(secondPage.promise);
      const { result } = renderHook(() => useVideoSearch());
      await act(() => result.current.search(state()));
      expect(result.current.loadingMore).toBe(false);

      let pending: Promise<number>;
      act(() => {
        pending = result.current.loadMore();
      });

      // The cards on screen answer the current query; only the list region is
      // busy, so the page has nothing new to announce as "loading".
      expect(result.current.loading).toBe(false);
      expect(result.current.loadingMore).toBe(true);

      secondPage.resolve({ videos: [video('b')], totalCount: 3 });
      await act(() => pending);

      expect(result.current.loadingMore).toBe(false);
    });

    it('resolves with how many videos the page appended', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
        .mockResolvedValueOnce(jsonResponse({ videos: [video('b'), video('c')], totalCount: 3 }));
      const { result } = renderHook(() => useVideoSearch());
      await act(() => result.current.search(state()));

      let appended = -1;
      await act(async () => {
        appended = await result.current.loadMore();
      });

      expect(appended).toBe(2);
    });

    it('resolves with nothing appended when the page failed', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
        .mockRejectedValueOnce(new Error('Network error'));
      const { result } = renderHook(() => useVideoSearch());
      await act(() => result.current.search(state()));

      let appended = -1;
      await act(async () => {
        appended = await result.current.loadMore();
      });

      expect(appended).toBe(0);
    });

    it('appends the next page and reports hasMore while results remain', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
        .mockResolvedValueOnce(jsonResponse({ videos: [video('b')], totalCount: 3 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));
      expect(result.current.hasMore).toBe(true);

      await act(() => result.current.loadMore());

      expect(result.current.videos).toEqual([video('a'), video('b')]);
      expect(result.current.hasMore).toBe(true);
      expect(fetchMock).toHaveBeenLastCalledWith('/api/videos/search?offset=1&limit=100', {
        signal: expect.any(AbortSignal),
      });
    });

    it('reports hasMore=false once everything is loaded', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 1 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));

      expect(result.current.videos).toHaveLength(1);
      expect(result.current.hasMore).toBe(false);
    });

    it('reports hasMore=false at the result window even though the index holds more', async () => {
      // Elasticsearch serves at most SEARCH_MAX_RESULT_WINDOW results by
      // offset: the next page can only come back empty, so the auto-load has
      // to stop here instead of spinning on it. The results window keeps the
      // rows loaded last, so what is on screen is bounded by that window even
      // when a single answer is larger than it.
      const atWindow = Array.from({ length: SEARCH_MAX_RESULT_WINDOW }, (_, index) => video(`v${index}`));
      fetchMock.mockResolvedValueOnce(jsonResponse({ videos: atWindow, totalCount: 37_438 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));

      expect(result.current.videos).toHaveLength(Math.min(SEARCH_MAX_RESULT_WINDOW, WINDOW_ROWS));
      expect(result.current.totalCount).toBe(37_438);
      expect(result.current.hasMore).toBe(false);
    });

    it('continues the search that produced the current results', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 2 }))
        .mockResolvedValueOnce(jsonResponse({ videos: [video('b')], totalCount: 2 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state({ query: 'drone', sort: 'relevance', category: 'fpv' })));
      await act(() => result.current.loadMore());

      expect(fetchMock).toHaveBeenLastCalledWith('/api/videos/search?q=drone&category=fpv&offset=1&limit=100', {
        signal: expect.any(AbortSignal),
      });
    });

    it('ignores a second loadMore while one is in flight', async () => {
      const page = deferred();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
        .mockReturnValueOnce(page.promise);
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));
      let first: Promise<number>;
      let second: Promise<number>;
      act(() => {
        first = result.current.loadMore();
        second = result.current.loadMore();
      });
      page.resolve({ videos: [video('b')], totalCount: 3 });
      await act(async () => {
        await first;
        await second;
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current.videos).toEqual([video('a'), video('b')]);
    });

    it('ignores an aborted request without touching the state', async () => {
      const abortError = new DOMException('The operation was aborted.', 'AbortError');
      fetchMock
        .mockRejectedValueOnce(abortError)
        .mockResolvedValueOnce(jsonResponse({ videos: [video('fresh')], totalCount: 1 }));
      const { result } = renderHook(() => useVideoSearch());

      // fired back to back: the second aborts the first before it settles
      await act(async () => {
        const stale = result.current.search(state({ query: 'old' }));
        const fresh = result.current.search(state({ query: 'new' }));
        await Promise.all([stale, fresh]);
      });

      expect(result.current.videos).toEqual([video('fresh')]);
      expect(result.current.error).toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it('reports a failed request and clears the previous results', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 1 }))
      .mockRejectedValueOnce(new Error('Network error'));
    const { result } = renderHook(() => useVideoSearch());

    await act(() => result.current.search(state()));
    expect(result.current.videos).toHaveLength(1);

    await act(() => result.current.search(state({ query: 'drone' })));

    expect(result.current).toMatchObject({ videos: [], totalCount: 0, error: 'Network error' });
    expect(toast.error).toHaveBeenCalledWith('Nie udało się wyszukać filmów: Network error', {
      id: 'video-search-error',
    });
  });

  it('keeps the pages already loaded when the next page fails', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 3 }))
      .mockRejectedValueOnce(new Error('Network error'));
    const { result } = renderHook(() => useVideoSearch());

    await act(() => result.current.search(state()));
    await act(() => result.current.loadMore());

    // Dropping the visible page on a failed "load more" left the user with an
    // empty screen and no way back to what they were reading.
    expect(result.current).toMatchObject({
      videos: [video('a')],
      totalCount: 3,
      hasMore: true,
      error: 'Network error',
    });
  });

  it('treats a non-2xx response as a failure', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    const { result } = renderHook(() => useVideoSearch());

    await act(() => result.current.search(state()));

    expect(result.current.error).toBe('Nie udało się wyszukać filmów');
  });

  it('recovers from an error on the next successful search', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce(jsonResponse({ videos: [video('a')], totalCount: 1 }));
    const { result } = renderHook(() => useVideoSearch());

    await act(() => result.current.search(state()));
    await act(() => result.current.search(state()));

    expect(result.current).toMatchObject({ videos: [video('a')], totalCount: 1, error: null });
  });

  describe('overlapping searches', () => {
    it('lets only the newest search write the results, however late the older reply is', async () => {
      const first = deferred();
      const second = deferred();
      fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { result } = renderHook(() => useVideoSearch());

      let firstDone: Promise<void>;
      let secondDone: Promise<void>;
      act(() => {
        firstDone = result.current.search(state({ category: 'lego' }));
        secondDone = result.current.search(state({ category: 'fpv' }));
      });

      second.resolve({ videos: [video('fpv')], totalCount: 1 });
      await act(() => secondDone);
      expect(result.current).toMatchObject({
        videos: [video('fpv')],
        totalCount: 1,
        loading: false,
      });

      first.resolve({ videos: [video('lego-1'), video('lego-2')], totalCount: 2 });
      await act(() => firstDone);

      expect(result.current).toMatchObject({
        videos: [video('fpv')],
        totalCount: 1,
        loading: false,
      });
    });

    it('ignores a failure of a search that has already been superseded', async () => {
      fetchMock
        .mockRejectedValueOnce(new Error('slow one died'))
        .mockResolvedValueOnce(jsonResponse({ videos: [video('fresh')], totalCount: 1 }));
      const { result } = renderHook(() => useVideoSearch());

      await act(async () => {
        const stale = result.current.search(state({ query: 'old' }));
        const fresh = result.current.search(state({ query: 'new' }));
        await Promise.all([stale, fresh]);
      });

      expect(result.current).toMatchObject({ videos: [video('fresh')], error: null });
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('keeps loading until the newest search settles, even after an older one has', async () => {
      const first = deferred();
      const second = deferred();
      fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { result } = renderHook(() => useVideoSearch());

      let firstDone: Promise<void>;
      act(() => {
        firstDone = result.current.search(state());
        void result.current.search(state({ sort: 'views-desc' }));
      });

      first.resolve({ videos: [video('old')], totalCount: 1 });
      await act(() => firstDone);

      expect(result.current.loading).toBe(true);
      expect(result.current.videos).toEqual([]);

      second.resolve({ videos: [video('new')], totalCount: 1 });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.videos).toEqual([video('new')]);
    });
  });

  describe('results window', () => {
    // servePages leaves a default implementation behind, so the tests after
    // this block get the mock back the way they expect it
    afterEach(() => {
      fetchMock.mockReset();
    });

    it('keeps asking for the rows after everything loaded while the window stops growing', async () => {
      const totalCount = 12 * SEARCH_DEFAULT_PAGE_SIZE;
      const offsets = servePages(totalCount);
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));
      for (let loaded = 1; loaded < 12; loaded += 1) {
        await act(() => result.current.loadMore());
        // However many pages are in, the window on screen stays the same size.
        expect(result.current.videos.length).toBeLessThanOrEqual(WINDOW_ROWS);
      }

      // Twelve pages asked for, each one the page after the last: releasing
      // rows must never make the hook ask for rows it already released.
      expect(offsets).toEqual(Array.from({ length: 12 }, (_, index) => index * SEARCH_DEFAULT_PAGE_SIZE));
      expect(result.current.videos).toHaveLength(WINDOW_ROWS);
      expect(result.current.videos.at(0)?.title).toBe(`Title v${totalCount - WINDOW_ROWS}`);
      expect(result.current.videos.at(-1)?.title).toBe(`Title v${totalCount - 1}`);
      expect(result.current.droppedCount).toBe(totalCount - WINDOW_ROWS);
      expect(result.current.totalCount).toBe(totalCount);
      expect(result.current.hasMore).toBe(false);
    });

    it('stops offering more once every row is loaded, though the window keeps only the last ones', async () => {
      const offsets = servePages(320);
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));
      for (let loaded = 1; loaded < 4; loaded += 1) {
        await act(() => result.current.loadMore());
      }

      expect(offsets).toEqual([0, 100, 200, 300]);
      expect(result.current.totalCount).toBe(320);
      // hasMore counts the rows the server handed over, so a window holding
      // 200 of 320 rows does not keep offering a page that is not there.
      expect(result.current.videos).toHaveLength(WINDOW_ROWS);
      expect(result.current.hasMore).toBe(false);
    });

    it('starts a new window when a fresh search lands', async () => {
      servePages(300);
      const { result } = renderHook(() => useVideoSearch());

      await act(() => result.current.search(state()));
      await act(() => result.current.loadMore());
      await act(() => result.current.loadMore());
      expect(result.current.droppedCount).toBe(100);

      await act(() => result.current.search(state({ query: 'other' })));

      expect(result.current.videos).toEqual(page(0));
      expect(result.current.droppedCount).toBe(0);
      expect(result.current.hasMore).toBe(true);
    });
  });
});
