import type { DeepServerTestEnv } from '@videodeck/test-infra/deepServerTestEnv';
import { createDeepServerTestEnv, folderConfig, videoFiles } from '@videodeck/test-infra/deepServerTestEnv';

// polish-ok: the seeded title is Polish on purpose — the search assertion
// proves the real analyzer folds diacritics (query 'gleboka' → 'Głęboka').
/**
 * Boots the REAL backend IN-PROCESS (vita-tracker style — no spawned
 * processes): the deep-server environment from @videodeck/test-infra imports
 * the real Express app after pointing it at the fake Elasticsearch, the mock
 * OpenAI server, the fake yt-dlp and a seeded temp folder. The only patch on
 * the client side is the fetch rewrite below.
 */

let env: DeepServerTestEnv | null = null;

/** An /api request the fetch proxy sent on to the backend */
interface ForwardedRequest {
  method: string;
  /** The path the page asked for, before the proxy put the backend's address in front */
  path: string;
}

const forwarded: ForwardedRequest[] = [];

/**
 * Every /api request of this test file so far, in the order the page sent
 * them, recorded the moment fetch is called: a journey counts the writes the
 * page sent, a request still in flight included.
 */
export function forwardedRequests(): readonly ForwardedRequest[] {
  return forwarded;
}

export async function startBackend(): Promise<DeepServerTestEnv> {
  if (env) {
    return env;
  }
  env = await createDeepServerTestEnv({ listen: true });
  // Seed the channel folders the scenarios operate on (files the fake
  // yt-dlp would have produced) and point VIDEOS_FOLDER_PATH at them. Two
  // folders with different categories give the filter journeys something
  // to narrow by; the three first-channel videos have distinct dates and
  // view counts to filter and sort by.
  await env.seedFolder('channel-integration', {
    ...videoFiles('deepE2e0001', 'Głęboka integracja'),
    ...videoFiles('deepE2e0002', 'Historia kosmosu', {
      upload_date: '20260215',
      view_count: 99_000,
      like_count: 777,
    }),
    ...videoFiles('deepE2e0003', 'Nowoczesne kino', {
      upload_date: '20260320',
      view_count: 5_000,
      like_count: 12,
    }),
    'config.json': folderConfig('https://www.youtube.com/@integrationchannel'),
  });
  await env.seedFolder('channel-two', {
    ...videoFiles('deepE2e0004', 'Drugi kanał wideo', { channel: 'Drugi kanał' }),
    'config.json': folderConfig('https://www.youtube.com/@secondchannel', 'other'),
  });
  env.setFolders('channel-integration', 'channel-two');
  const baseUrl = env.baseUrl;
  if (!baseUrl) {
    throw new Error('the integration environment did not start an HTTP listener');
  }

  const originalFetch = globalThis.fetch.bind(globalThis);
  /**
   * A browser sends the page's Origin on every write, and Node's fetch sends
   * none, which the server would let through the way it lets curl through. So
   * the proxy adds one: the server's own address, never jsdom's
   * http://localhost:3000, which the server trusts by itself as one of the
   * development client origins. Every write journey then depends on the rule
   * that a page served from the UI's own address may write.
   */
  const withPageOrigin = (init: RequestInit | undefined): RequestInit | undefined => {
    if (['GET', 'HEAD'].includes((init?.method ?? 'GET').toUpperCase())) {
      return init;
    }
    const headers = new Headers(init?.headers);
    headers.set('Origin', baseUrl);
    return { ...init, headers };
  };
  globalThis.fetch = function integrationFetchProxy(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('/api')) {
      forwarded.push({ method: (init?.method ?? 'GET').toUpperCase(), path: url });
      return originalFetch(`${baseUrl}${url}`, withPageOrigin(init));
    }
    return originalFetch(input, init);
  } as typeof fetch;

  return env;
}

export async function stopBackend(): Promise<void> {
  if (!env) {
    return;
  }
  await env.dispose();
  env = null;
}

/**
 * Drop the server's module-level state between tests: the 5 s /api/status
 * body, the summary cache and the index-maintenance flag. The app is booted
 * in-process, so those outlive a test the same way the client's own store
 * does, and the test that stops the fake cluster would otherwise hand the
 * next reader its cached "elasticsearch: down" answer for the whole TTL. The
 * server suite resets the same three pieces in its own setup; this suite
 * reaches the app over HTTP and asks the environment for it instead.
 */
export async function resetServerState(): Promise<void> {
  await env?.resetServerState();
}
