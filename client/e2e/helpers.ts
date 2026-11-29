import type { Page } from '@playwright/test';
import type { ChannelsResponse } from '@videodeck/shared/api';
import { ChannelsResponseSchema, SearchResponseSchema, VideoSummaryResponseSchema } from '@videodeck/shared/schemas';

/** One video for the mocked search responses */
export interface E2eVideo {
  baseName: string;
  title: string;
  description?: string;
  videoPath: string;
  thumbnailPath: string;
  folderPath: string;
  videoId?: string;
  subtitlePath?: string;
  comments?: unknown[];
}

export const video = (baseName: string, title: string, overrides: Partial<E2eVideo> = {}): E2eVideo => ({
  baseName,
  title,
  description: 'A description',
  videoPath: `${baseName}.mp4`,
  thumbnailPath: `${baseName}.webp`,
  folderPath: '/videos/e2e',
  comments: [],
  ...overrides,
});

/** JSON response helper */
/**
 * Expands a channel row on the download console so its folder section (config
 * form and video list, which loads with the row) renders. The row only opens
 * once the status reports its list.json, which the default mock does. Without
 * a name the first channel is used.
 */
export async function expandChannel(page: Page, name?: string): Promise<void> {
  const row =
    name === undefined ? page.locator('.channel-row').first() : page.locator('.channel-row', { hasText: name });
  await row.getByRole('button', { name: 'Pokaż filmy' }).click();
}

export const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

/**
 * Stub every /api call the client makes. `search` receives the parsed query
 * params and returns the response body; details/categories/list are static.
 * Routes are registered on the browser context, so popups (the video card
 * opens a new tab) inherit them too.
 */
/** What a test can pin down; everything else gets the default answer */
export interface MockApiHandlers {
  search?: (params: URLSearchParams) => unknown;
  categories?: string[];
  details?: unknown;
  status?: unknown;
  list?: unknown;
  /** Body of GET /api/videos/channels: the filter names and the folder map */
  channels?: unknown;
  /** Body of GET /api/health; a degraded stack is `{ status: 'degraded', elasticsearch: 'down', revision: 1 }` */
  health?: unknown;
  /**
   * Frames the mocked GET /api/events stream delivers AFTER its opening one,
   * which is how a drive arriving while the page is open looks to the client.
   */
  libraryFrames?: unknown[];
  /** Body of the folder queue GET (log-free, capped); defaults to an empty queue */
  queue?: unknown;
  /** Body of GET /api/folder/queue/summaries; defaults to zeroed counters */
  queueSummary?: unknown;
  /** Body of GET /api/folder/queue/:jobId (one job with its log tail) */
  queueJob?: unknown;
  /** Body of GET /api/folder/summaries; defaults to no counts at all */
  summaries?: unknown;
  /** Body of GET /api/folder/state: the per-video badges, orphans and counts */
  state?: unknown;
}

/**
 * The three GETs under the queue prefix: the counters the console polls, one
 * job with its log tail, or the capped, log-free list.
 */
function queueGetBody(path: string, handlers: MockApiHandlers, queuePaused: boolean): unknown {
  if (path.endsWith('/queue/summaries')) {
    return (
      handlers.queueSummary ?? {
        paused: queuePaused,
        counts: { queued: 0, running: 0, done: 0, error: 0, cancelled: 0 },
        folders: {},
        running: [],
      }
    );
  }
  if (/\/queue\/[^/]+$/.test(path)) {
    return handlers.queueJob ?? { job: null };
  }
  return handlers.queue ?? { jobs: [], total: 0, paused: queuePaused };
}

export async function mockApi(page: Page, handlers: MockApiHandlers = {}): Promise<void> {
  const context = page.context();
  // The readiness probe behind the outage banner (see ElasticsearchBanner)
  await context.route('**/api/health', async (route) => {
    const body = (handlers.health ?? { status: 'ok', elasticsearch: 'ok', revision: 1 }) as { elasticsearch?: string };
    await route.fulfill(json(body, body.elasticsearch === 'down' ? 503 : 200));
  });
  // GET /api/events: the page holds this stream open for the session, so the
  // mock answers one opening frame instead of leaking the request to the vite
  // proxy. The connection then ends, which makes the client reconnect on its
  // own schedule; a route that stays pending would do the same job, with a
  // hanging request per page to explain. A test may add frames after the
  // opening one, which is what a drive arriving mid-session looks like.
  await context.route('**/api/events', (route) => {
    const frames = [
      { type: 'library', revision: 1, folders: ['/videos/e2e'], unavailable: [] },
      ...(handlers.libraryFrames ?? []),
    ];
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    });
  });
  await context.route('**/api/videos/search**', async (route) => {
    const url = new URL(route.request().url());
    const body = handlers.search?.(url.searchParams) ?? { videos: [], totalCount: 0 };
    // The fixtures are hand-written JSON, so they are parsed through the same
    // contract the backend answers with: a drifting fixture fails here, with
    // the field name, instead of in a UI assertion three steps later.
    const parsed = SearchResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new Error(`e2e search fixture does not match the contract: ${parsed.error.message}`);
    }
    await route.fulfill(json(parsed.data));
  });
  await context.route('**/api/videos/categories', (route) =>
    route.fulfill(json({ categories: handlers.categories ?? ['fpv', 'lego'] })),
  );
  await context.route('**/api/videos/channels', async (route) => {
    const body =
      handlers.channels ??
      ({
        channels: ['Kanał E2E'],
        folders: { '/videos/e2e': 'Kanał E2E' },
        channelCategories: { 'Kanał E2E': 'fpv' },
      } satisfies ChannelsResponse);
    // Same contract check as the search fixture above, for the same reason
    const parsed = ChannelsResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new Error(`e2e channels fixture does not match the contract: ${parsed.error.message}`);
    }
    await route.fulfill(json(parsed.data));
  });
  await context.route('**/api/videos/**/details', async (route) => {
    const body = handlers.details ?? {
      details: {
        title: 'Szczegóły filmu',
        description: 'Opis testowy',
        uploadDate: '20240615',
        viewCount: 1234,
        likeCount: 56,
        channelName: 'Kanał E2E',
        comments: [],
        commentCount: 0,
        videoPath: 'hedgehogs.mp4',
        thumbnailPath: 'hedgehogs.webp',
        subtitles: [],
        folderPath: '/videos/e2e',
      },
    };
    await route.fulfill(json(body));
  });
  await context.route('**/api/videos/**/summary', async (route) => {
    // A GET reads the stored summary, and this mock stores none; the button's
    // POST generates one
    const body =
      route.request().method() === 'POST'
        ? { status: 'ready', summary: 'Streszczenie E2E' }
        : { status: 'none', canGenerate: true };
    // Same contract check as the search fixture above, for the same reason
    const parsed = VideoSummaryResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new Error(`e2e summary fixture does not match the contract: ${parsed.error.message}`);
    }
    await route.fulfill(json(parsed.data));
  });
  await context.route('**/api/videos/**/comments**', (route) =>
    route.fulfill(
      json({
        comments: [{ id: 'e2e-c2', text: 'Komentarz drugi' }],
        totalCount: 2,
        offset: 1,
      }),
    ),
  );
  await context.route('**/api/status', (route) =>
    route.fulfill(
      json(
        handlers.status ?? {
          videosFolderPath: ['/videos/e2e'],
          folderConfigs: { '/videos/e2e': { channelUrl: 'https://yt/@e2e', category: 'fpv' } },
          downloadDefaults: { maxHeight: 2160, subLangs: ['en'], writeComments: true },
          indexedFolders: ['/videos/e2e'],
          // The console opens a row on its list.json, so the default channel
          // has one: a spec that wants a shut row passes its own status
          listExists: { '/videos/e2e': true },
          unavailableFolders: [],
          status: 'ok',
          elasticsearch: 'ok',
        },
      ),
    ),
  );
  await context.route('**/api/folder/summaries', (route) =>
    route.fulfill(json(handlers.summaries ?? { summaries: {} })),
  );
  // The list the folder section loads on its own
  await context.route('**/api/folder/list**', (route) =>
    route.fulfill(
      json(
        handlers.list ?? {
          videos: [],
          downloadStatuses: {},
          lastUpdatedDates: {},
        },
      ),
    ),
  );
  // The per-video state the badges, the filter chips and the orphan group read
  await context.route('**/api/folder/state**', (route) =>
    route.fulfill(
      json(
        handlers.state ?? {
          folderPath: '/videos/e2e',
          videos: [],
          orphans: [],
          drift: { missingFromArchive: [], missingFromDisk: [] },
          counts: { videos: 0, downloaded: 0, incomplete: 0, notDownloaded: 0, orphans: 0 },
        },
      ),
    ),
  );
  // Video/thumbnail/subtitle files: serve a tiny placeholder instead of
  // leaking the request to the vite proxy (ECONNREFUSED noise on CI)
  await context.route('**/api/videos/file/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.alloc(1) }),
  );
  // the download queue hook polls while it thinks jobs may exist; the mock
  // keeps the pause state like the real server, so a late GET cannot race
  // a pause click. The route is a REGEX on purpose: the glob `queue*` does
  // not match `/queue/pause`, `/queue/resume` or `/queue/finished` (a single
  // `*` stops at `/`), which leaked those requests to the vite proxy and
  // made the pause test depend on a live backend.
  let queuePaused = false;
  await context.route(/\/api\/folder\/queue/, (route) => {
    const request = route.request();
    const url = request.url();
    if (request.method() === 'GET') {
      return route.fulfill(json(queueGetBody(new URL(url).pathname, handlers, queuePaused)));
    }
    if (request.method() === 'POST' && /queue\/(pause|resume)/.test(url)) {
      // Match the PATH segment: the resume URL carries `?paused=0` in its
      // query, so `url.includes('pause')` would misread it as a pause.
      queuePaused = url.includes('/pause');
      return route.fulfill(json({ paused: queuePaused }));
    }
    if (request.method() === 'DELETE' && url.endsWith('/finished')) {
      return route.fulfill(json({ cleared: 0 }));
    }
    if (request.method() === 'POST') {
      return route.fulfill(json({ jobs: [], skipped: [] }));
    }
    return route.fulfill(json({ cancelled: 0 }));
  });
}
