import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { initialState } from '../reducers/videoSummaryReducer';
import type { MockResponse } from '../test/fetchMock';
import { installFetchMock } from '../test/fetchMock';
import { toast } from '../test/toastMock';
import { getElasticsearchState, resetElasticsearchState } from '../utils/elasticsearchStatus';
import { useVideoSummary } from './useVideoSummary';

const fetchMock = installFetchMock();

const json = (body: unknown, status = 200): MockResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** The section shows progress and failures itself: no toast of any kind */
function expectNoToast(): void {
  expect(toast.loading).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
}

/**
 * The 403 that server/src/routes/http.ts answers to a write without a
 * Sec-Fetch-Site header from an origin it does not trust
 */
const FOREIGN_ORIGIN_REFUSAL = {
  error: 'Forbidden',
  message:
    'Requests from another origin are not allowed. List its host in ALLOWED_HOSTS or the origin in CORS_ORIGINS.',
};

/** A fetch that never answers, and rejects the way the browser does once its signal aborts */
function pendingUntilAborted(_url: string, init?: RequestInit): Promise<MockResponse> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });
}

/** Mount the hook for a subtitled video and wait for the read on mount to settle */
async function renderRead() {
  const rendered = renderHook(() => useVideoSummary('video1', 'video1.vtt'));
  await waitFor(() => {
    expect(rendered.result.current.state.loading).toBe(false);
  });
  return rendered;
}

describe('useVideoSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  it('does not fetch and fires no toast without a subtitle file', async () => {
    const { result } = renderHook(() => useVideoSummary('video1', undefined));

    await waitFor(() => {
      expect(result.current.state.loading).toBe(false);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(toast.loading).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('reads on mount without a toast', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));

    const { result } = renderHook(() => useVideoSummary('video1', 'video1.vtt'));

    await waitFor(() => {
      expect(result.current.state.loading).toBe(false);
    });

    expect(toast.loading).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.state).toEqual({
      summary: null,
      truncated: false,
      canGenerate: true,
      loading: false,
      generating: false,
      error: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/videos/video1/summary', { signal: expect.any(AbortSignal) });
  });

  it('reads that a server without a provider offers no summary', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: false }));

    const { result } = await renderRead();

    expect(result.current.state.canGenerate).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoToast();
  });

  it('generate() sends a bodiless POST and shows the summary it made', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'Fresh summary.' }));
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    expect(result.current.state.generating).toBe(true);
    await waitFor(() => {
      expect(result.current.state.summary).toBe('Fresh summary.');
    });

    expect(result.current.state).toEqual({
      summary: 'Fresh summary.',
      truncated: false,
      canGenerate: false,
      loading: false,
      generating: false,
      error: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/videos/video1/summary', {
      method: 'POST',
      signal: expect.any(AbortSignal),
    });
    expect(fetchMock.mock.calls[1]?.[1]).not.toHaveProperty('body');
    expect(fetchMock.mock.calls[1]?.[1]).not.toHaveProperty('headers');
    expectNoToast();
  });

  it('shows a stored summary without a click', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'ready', summary: 'A short summary.', truncated: true }));

    const { result } = await renderRead();

    expect(result.current.state).toEqual({ ...initialState, summary: 'A short summary.', truncated: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoToast();
  });

  it('generate() names the settings that turn summaries on when the POST answers 503', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json({ error: 'Summaries are disabled' }, 503));
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    await waitFor(() => {
      expect(result.current.state.error).toBe(i18n.t('video.summaryUnavailable'));
    });

    expect(result.current.state.canGenerate).toBe(true);
    expect(result.current.state.generating).toBe(false);
    expectNoToast();
  });

  it('generate() keeps the generic failure for a 503 that reports Elasticsearch down', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(
      json({ error: 'Elasticsearch is not reachable', code: 'elasticsearch_unavailable' }, 503),
    );
    try {
      const { result } = await renderRead();

      act(() => {
        result.current.generate();
      });
      await waitFor(() => {
        expect(result.current.state.error).toBe(i18n.t('video.summaryFailed'));
      });

      expect(getElasticsearchState()).toBe('down');
      expectNoToast();
    } finally {
      resetElasticsearchState();
    }
  });

  it.each([
    { status: 403, body: FOREIGN_ORIGIN_REFUSAL, shown: FOREIGN_ORIGIN_REFUSAL.message },
    {
      status: 401,
      body: { error: 'Unauthorized', message: 'Missing or invalid API token' },
      shown: 'Missing or invalid API token',
    },
    { status: 429, body: { error: 'Too many requests' }, shown: 'Too many requests' },
  ])('generate() shows the refusal message when the POST answers $status', async ({ status, body, shown }) => {
    // The refusal names the setting that would let the request in, and the hook
    // shows it the way the other writes do
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json(body, status));
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    await waitFor(() => {
      expect(result.current.state.generating).toBe(false);
    });

    expect(result.current.state.error).toBe(shown);
    expect(result.current.state.canGenerate).toBe(true);
    expectNoToast();
  });

  it('generate() keeps the generic failure for a refusal whose body says nothing', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    // A proxy's own 403 page: not the API's error shape
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => '<html>Forbidden</html>' });
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    await waitFor(() => {
      expect(result.current.state.generating).toBe(false);
    });

    expect(result.current.state.error).toBe(i18n.t('video.summaryFailed'));
  });

  it('generate() reports a failure inline and keeps the offer', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    await waitFor(() => {
      expect(result.current.state.error).toBe(i18n.t('video.summaryFailed'));
    });

    expect(result.current.state.canGenerate).toBe(true);
    expect(result.current.state.generating).toBe(false);
    expectNoToast();
  });

  it('generate() reports a network failure inline', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { result } = await renderRead();

    act(() => {
      result.current.generate();
    });
    await waitFor(() => {
      expect(result.current.state.error).toBe(i18n.t('video.summaryFailed'));
    });

    expect(result.current.state.generating).toBe(false);
    expectNoToast();
  });

  it('stays quiet on a 404', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Subtitle not found' }, 404));

    const { result } = await renderRead();

    expect(result.current.state).toEqual(initialState);
    expectNoToast();
  });

  it('reports a failed read inline', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));

    const { result } = await renderRead();

    expect(result.current.state.error).toBe(i18n.t('errors.loadSummary'));
    expect(result.current.state.canGenerate).toBe(false);
    expectNoToast();
  });

  it('generate() sends nothing for a video without subtitles', () => {
    const { result } = renderHook(() => useVideoSummary('video1', undefined));

    act(() => {
      result.current.generate();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.state).toEqual(initialState);
  });

  it('aborts the read when the page goes away', () => {
    fetchMock.mockImplementationOnce(pendingUntilAborted);
    const { result, unmount } = renderHook(() => useVideoSummary('video1', 'video1.vtt'));
    expect(result.current.state.loading).toBe(true);

    unmount();

    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('aborts a running POST when the page goes away', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'none', canGenerate: true }));
    fetchMock.mockImplementationOnce(pendingUntilAborted);
    const { result, unmount } = await renderRead();

    act(() => {
      result.current.generate();
    });
    expect(result.current.state.generating).toBe(true);

    unmount();

    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  });
});
