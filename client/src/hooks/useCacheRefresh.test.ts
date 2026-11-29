import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReindexStatus } from '@videodeck/shared/api';
import { INDEX_RECREATION_RUNNING_CODE } from '@videodeck/shared/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import type { MockResponse } from '../test/fetchMock';
import { installFetchMock } from '../test/fetchMock';
import { toast } from '../test/toastMock';
import {
  DEFAULT_POLL_INTERVAL_MS,
  resetReindexState,
  refreshCache as startReindexRun,
  subscribeReindexFinished,
  subscribeReindexProgress,
} from '../utils/reindexStore';
import { formatReindexMenuLabel, formatReindexProgress, formatReindexResult, useCacheRefresh } from './useCacheRefresh';

const LOADING_TOAST_ID = 'toast-id';

const fetchMock = installFetchMock();

const START_URL = '/api/videos/refreshCache';
const STATUS_URL = '/api/videos/refreshCache/status';

const finished = (overrides: Partial<ReindexStatus> = {}): ReindexStatus => ({
  running: false,
  foldersDone: 2,
  foldersTotal: 2,
  filesDone: 10,
  filesTotal: 10,
  indexed: 20,
  skipped: 0,
  rejected: 0,
  errors: [],
  folderErrors: 0,
  ...overrides,
});

const running = (overrides: Partial<ReindexStatus> = {}): ReindexStatus => ({
  running: true,
  currentFolder: '/videos/channel-a',
  foldersDone: 0,
  foldersTotal: 2,
  filesDone: 3,
  filesTotal: 10,
  indexed: 3,
  skipped: 0,
  rejected: 0,
  errors: [],
  folderErrors: 0,
  ...overrides,
});

const withoutFolder = ({ currentFolder: _folder, ...status }: ReindexStatus): ReindexStatus => status;

const jsonResponse = (body: unknown, status = 200): MockResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** Route fetch by URL; status responses are served in order, last one repeats */
function mockServer(startResponse: MockResponse, statuses: MockResponse[]) {
  const queue = [...statuses];
  fetchMock.mockImplementation(async (url) => {
    if (url === START_URL) return startResponse;
    if (url === STATUS_URL) {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next) return next;
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

const statusCalls = () => fetchMock.mock.calls.filter(([url]) => url === STATUS_URL).length;

/** A run is app state now, so a test that leaves one behind would decide the next */
beforeEach(() => {
  resetReindexState();
});

describe('formatReindexMenuLabel', () => {
  it('names the folder the run is on, so the menu shows progress without the toast', () => {
    expect(formatReindexMenuLabel(running({ foldersDone: 55, foldersTotal: 90 }))).toBe(
      i18n.t('reindex.refreshingProgress', { done: 56, total: 90 }),
    );
  });

  it('falls back to the plain label before the first status arrives', () => {
    expect(formatReindexMenuLabel(null)).toBe(i18n.t('reindex.refreshing'));
    expect(formatReindexMenuLabel(running({ foldersTotal: 0 }))).toBe(i18n.t('reindex.refreshing'));
  });

  it('never counts past the total', () => {
    expect(formatReindexMenuLabel(running({ foldersDone: 90, foldersTotal: 90 }))).toBe(
      i18n.t('reindex.refreshingProgress', { done: 90, total: 90 }),
    );
  });
});

describe('formatReindexProgress', () => {
  it('shows folder, file progress and indexed count', () => {
    expect(formatReindexProgress(running())).toBe(
      'Indeksowanie · folder 1/2 · channel-a · 3/10 plików · 3 zindeksowanych',
    );
  });

  it('omits parts that are not known yet', () => {
    expect(formatReindexProgress(withoutFolder(running({ foldersTotal: 0, filesTotal: 0, indexed: 0 })))).toBe(
      'Indeksowanie · 0 zindeksowanych',
    );
  });

  it('falls back to the whole path when there is no segment to name', () => {
    // A folder at the filesystem root is all separators, so its last segment is
    // empty: the path itself beats a blank part in the toast
    expect(formatReindexProgress(running({ currentFolder: '/' }))).toBe(
      'Indeksowanie · folder 1/2 · / · 3/10 plików · 3 zindeksowanych',
    );
  });
});

describe('formatReindexResult', () => {
  it('summarises a clean run', () => {
    expect(formatReindexResult(finished())).toBe('Indeksowanie zakończone: 20 filmów zindeksowanych');
  });

  it('reports a skipped run (every folder already cached) specially', () => {
    expect(formatReindexResult(finished({ foldersTotal: 0, indexed: 0 }))).toBe(
      'Wszystkie foldery mają już indeks w Elasticsearch — nic do zrobienia',
    );
  });

  it('mentions skipped files and folder errors', () => {
    expect(formatReindexResult(finished({ skipped: 2, errors: ['a', 'b'], folderErrors: 2 }))).toBe(
      'Indeksowanie zakończone: 20 filmów zindeksowanych, 2 pominiętych, 2 błędy folderów',
    );
    expect(formatReindexResult(finished({ errors: ['a'], folderErrors: 1 }))).toBe(
      'Indeksowanie zakończone: 20 filmów zindeksowanych, 1 błąd folderu',
    );
  });

  it('counts every failed folder and names the documents Elasticsearch refused', () => {
    // The reindex status keeps at most 20 error messages, so a count read from
    // them stopped at 20, and a document Elasticsearch refused used to count as
    // one more skipped file
    const errors = Array.from({ length: 20 }, (_unused, n) => `Error scanning folder /videos/${n}`);

    expect(formatReindexResult(finished({ skipped: 1, rejected: 3, errors, folderErrors: 25 }))).toBe(
      [
        i18n.t('reindex.finishedWithSkipped', { indexed: 20, skipped: 1 }),
        i18n.t('reindex.rejected', { count: 3 }),
        i18n.t('reindex.folderError', { count: 25 }),
      ].join(', '),
    );
  });
});

describe('useCacheRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should initialize with loading false and no status', () => {
    const { result } = renderHook(() => useCacheRefresh());

    expect(result.current.loading).toBe(false);
    expect(result.current.status).toBeNull();
    expect(typeof result.current.refreshCache).toBe('function');
  });

  it('should set loading to true while the reindex runs', async () => {
    mockServer(jsonResponse({ message: 'Cache refresh process started', status: 'ok' }), [jsonResponse(finished())]);

    const { result } = renderHook(() => useCacheRefresh());

    act(() => {
      result.current.refreshCache();
    });

    expect(result.current.loading).toBe(true);

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
  });

  it('asks the server to skip cached folders when onlyMissing is set', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (url === '/api/videos/refreshCache?onlyMissing=1') {
        return jsonResponse({ message: 'Cache refresh process started', status: 'ok' });
      }
      if (url === STATUS_URL) {
        return jsonResponse(finished({ foldersTotal: 0, indexed: 0 }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const { result } = renderHook(() => useCacheRefresh());

    let done: Promise<void> | undefined;
    act(() => {
      done = result.current.refreshCache({ onlyMissing: true });
    });
    await act(async () => {
      await done;
    });

    const startCalls = fetchMock.mock.calls
      .map(([url]) => url)
      .filter((url) => url === START_URL || url === `${START_URL}?onlyMissing=1`);
    expect(startCalls).toEqual(['/api/videos/refreshCache?onlyMissing=1']);
    expect(toast.success).toHaveBeenCalledWith('Wszystkie foldery mają już indeks w Elasticsearch — nic do zrobienia', {
      id: LOADING_TOAST_ID,
    });
  });

  it('starts the reindex, reads the status and shows the summary', async () => {
    mockServer(jsonResponse({ message: 'Cache refresh process started', status: 'ok' }), [
      jsonResponse(finished({ indexed: 2561, skipped: 2 })),
    ]);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(fetchMock).toHaveBeenCalledWith(START_URL, { method: 'POST', signal: expect.any(AbortSignal) });
    expect(fetchMock).toHaveBeenCalledWith(STATUS_URL, { signal: expect.any(AbortSignal) });
    expect(toast.loading).toHaveBeenCalledWith('Rozpoczynanie odświeżania indeksu...');
    expect(toast.success).toHaveBeenCalledWith('Indeksowanie zakończone: 2561 filmów zindeksowanych, 2 pominiętych', {
      id: LOADING_TOAST_ID,
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.status).toEqual(finished({ indexed: 2561, skipped: 2 }));
  });

  it('polls the status and updates the loading toast until the run is over', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [
      jsonResponse(running()),
      jsonResponse(running({ foldersDone: 1, currentFolder: '/videos/channel-b', filesDone: 5, indexed: 15 })),
      jsonResponse(finished()),
    ]);

    const { result } = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));

    let done: Promise<void> | undefined;
    act(() => {
      done = result.current.refreshCache();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusCalls()).toBe(1);
    expect(toast.loading).toHaveBeenLastCalledWith(
      'Indeksowanie · folder 1/2 · channel-a · 3/10 plików · 3 zindeksowanych',
      { id: LOADING_TOAST_ID },
    );
    expect(result.current.loading).toBe(true);
    expect(result.current.status?.running).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(statusCalls()).toBe(2);
    expect(toast.loading).toHaveBeenLastCalledWith(
      'Indeksowanie · folder 2/2 · channel-b · 5/10 plików · 15 zindeksowanych',
      { id: LOADING_TOAST_ID },
    );
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await done;
    });
    expect(statusCalls()).toBe(3);
    expect(toast.success).toHaveBeenCalledWith('Indeksowanie zakończone: 20 filmów zindeksowanych', {
      id: LOADING_TOAST_ID,
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.status?.running).toBe(false);
  });

  it('keeps following the run after the surface that started it unmounts', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse(running()), jsonResponse(finished())]);

    const { result, unmount } = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));

    let done: Promise<void> | undefined;
    act(() => {
      done = result.current.refreshCache();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusCalls()).toBe(1);
    expect(result.current.status?.running).toBe(true);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await done;
    });

    // The run belongs to the app, not to the component that started it: it is
    // followed to the end and reported once, so a page the operator navigated
    // away from cannot leave a half-tracked job behind
    expect(statusCalls()).toBe(2);
    expect(toast.success).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('shares one run between two surfaces instead of one run each', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse(running()), jsonResponse(finished())]);
    const first = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));
    const second = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));

    let done: Promise<void> | undefined;
    act(() => {
      done = first.result.current.refreshCache();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Both surfaces describe the same server job
    expect(second.result.current.loading).toBe(true);
    expect(second.result.current.status?.running).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await done;
    });

    expect(fetchMock.mock.calls.filter(([url]) => url === START_URL)).toHaveLength(1);
    expect(second.result.current.loading).toBe(false);
    vi.useRealTimers();
  });

  it('joins the run in flight instead of starting a second one', async () => {
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse(finished())]);
    const { result } = renderHook(() => useCacheRefresh());

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    await act(async () => {
      first = result.current.refreshCache();
      second = result.current.refreshCache();
      await Promise.all([first, second]);
    });

    expect(fetchMock.mock.calls.filter(([url]) => url === START_URL)).toHaveLength(1);
    // One run, one progress toast: the id is minted by the run, not the click
    expect(toast.loading).toHaveBeenCalledTimes(1);
  });

  it('tells every finished subscriber once, with the final status', async () => {
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse(finished())]);
    const heard: ReindexStatus[] = [];
    const unsubscribe = subscribeReindexFinished((status) => heard.push(status));
    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });
    unsubscribe();

    expect(heard).toHaveLength(1);
    expect(heard[0]?.indexed).toBe(20);
  });

  it('follows an already running reindex on 409 instead of failing', async () => {
    mockServer(jsonResponse({ error: 'Reindex already running' }, 409), [jsonResponse(finished())]);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.loading).toHaveBeenCalledWith(i18n.t('reindex.alreadyRunning'), {
      id: LOADING_TOAST_ID,
    });
    expect(toast.success).toHaveBeenCalledWith(i18n.t('reindex.finished', { indexed: 20, skipped: 0 }), {
      id: LOADING_TOAST_ID,
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports a refused start when the index rebuild holds the lock, never a stale success', async () => {
    // The 409 comes from POST /recreateIndices' job. /refreshCache/status still
    // describes the LAST reindex, so following it (as the plain 409 path does)
    // toasts a success for a run that never started.
    mockServer(
      jsonResponse(
        {
          error: 'Index recreation running',
          message: 'An index recreation is in progress',
          code: INDEX_RECREATION_RUNNING_CODE,
        },
        409,
      ),
      [jsonResponse(finished())],
    );

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('reindex.recreationRunning'), { id: LOADING_TOAST_ID });
    expect(toast.success).not.toHaveBeenCalled();
    expect(statusCalls()).toBe(0);
    expect(result.current.loading).toBe(false);
  });

  it('announces every finished folder so the open results can catch up mid-run', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [
      jsonResponse(running({ foldersDone: 0, foldersTotal: 3 })),
      jsonResponse(running({ foldersDone: 1, foldersTotal: 3 })),
      jsonResponse(finished({ foldersDone: 3, foldersTotal: 3 })),
    ]);
    const heard: number[] = [];
    const unsubscribe = subscribeReindexProgress((status) => heard.push(status.foldersDone));

    const { result } = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));
    let done: Promise<void> | undefined;
    act(() => {
      done = result.current.refreshCache();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await done;
    });
    unsubscribe();

    // The last status arrives as the finished event, not as a progress step,
    // so a page never searches twice for the same folder.
    expect(heard).toEqual([0, 1]);
  });

  it('reports folder errors from the final status as an error toast', async () => {
    mockServer(jsonResponse({ status: 'ok' }), [
      jsonResponse(
        finished({
          errors: ['Error scanning folder /videos/x: ENOENT'],
          folderErrors: 1,
          lastError: 'Error scanning folder /videos/x: ENOENT',
        }),
      ),
    ]);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith(
      'Indeksowanie zakończone: 20 filmów zindeksowanych, 1 błąd folderu. Error scanning folder /videos/x: ENOENT',
      { id: LOADING_TOAST_ID },
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
  });

  it('should handle HTTP error response with custom message', async () => {
    // The API contract always carries `error`; `message` is the optional detail
    mockServer(jsonResponse({ error: 'Service unavailable' }, 503), []);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('Service unavailable', { id: LOADING_TOAST_ID });
    expect(toast.success).not.toHaveBeenCalled();
    expect(statusCalls()).toBe(0);
    expect(result.current.loading).toBe(false);
  });

  it('should handle HTTP error response without message', async () => {
    mockServer(jsonResponse({}, 500), []);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('HTTP error! status: 500', { id: LOADING_TOAST_ID });
  });

  it('should handle HTTP error when json parsing fails', async () => {
    mockServer(
      {
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('JSON parse error');
        },
      },
      [],
    );

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('HTTP error! status: 500', { id: LOADING_TOAST_ID });
  });

  it('reports a failing status endpoint', async () => {
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse({}, 500)]);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('Nie udało się odczytać statusu indeksowania (HTTP 500)', {
      id: LOADING_TOAST_ID,
    });
    expect(result.current.loading).toBe(false);
  });

  it('should handle network error', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Network request failed'));

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('Network request failed', { id: LOADING_TOAST_ID });
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
  });

  it('should handle unknown error type', async () => {
    fetchMock.mockRejectedValueOnce('Unknown error');

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('Nie udało się rozpocząć odświeżania indeksu', {
      id: LOADING_TOAST_ID,
    });
    expect(result.current.loading).toBe(false);
  });

  it('reports folder errors without a detail line the server did not send', async () => {
    mockServer(jsonResponse({ status: 'ok' }), [
      jsonResponse(finished({ errors: ['Error scanning folder /videos/x'], folderErrors: 1 })),
    ]);

    const { result } = renderHook(() => useCacheRefresh());

    await act(async () => {
      await result.current.refreshCache();
    });

    expect(toast.error).toHaveBeenCalledWith('Indeksowanie zakończone: 20 filmów zindeksowanych, 1 błąd folderu.', {
      id: LOADING_TOAST_ID,
    });
  });

  it('skips the status poll while the tab is hidden, and picks the progress up when it returns', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [
      jsonResponse(running()),
      jsonResponse(running({ foldersDone: 1, currentFolder: '/videos/channel-b', filesDone: 5, indexed: 15 })),
      jsonResponse(finished()),
    ]);
    const { result } = renderHook(() => useCacheRefresh({ pollIntervalMs: 1000 }));

    let done: Promise<void> | undefined;
    act(() => {
      done = result.current.refreshCache();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusCalls()).toBe(1);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    // Hidden means "do not ask": the server keeps working with no reader, and
    // the run stays in flight rather than erroring or finishing early
    expect(statusCalls()).toBe(1);
    expect(result.current.status?.running).toBe(true);

    visibility.mockRestore();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    });

    expect(statusCalls()).toBe(3);
    expect(toast.success).toHaveBeenCalledWith('Indeksowanie zakończone: 20 filmów zindeksowanych', {
      id: LOADING_TOAST_ID,
    });
    expect(result.current.loading).toBe(false);
  });

  it('polls at the store default when the caller asks for no interval', async () => {
    vi.useFakeTimers();
    mockServer(jsonResponse({ status: 'ok' }), [jsonResponse(running()), jsonResponse(finished())]);

    // The store's own entry point, as a surface that does not care about the
    // cadence calls it
    const done = startReindexRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS - 1);
    expect(statusCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(statusCalls()).toBe(2);
    expect(toast.success).toHaveBeenCalledWith('Indeksowanie zakończone: 20 filmów zindeksowanych', {
      id: LOADING_TOAST_ID,
    });
  });
});
