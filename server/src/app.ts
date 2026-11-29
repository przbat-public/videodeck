import { randomUUID } from 'node:crypto';
import type { ApiError, HealthResponse } from '@videodeck/shared/api';
import cors from 'cors';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import {
  getAllowedHosts,
  getCorsOrigins,
  getExtensionOrigins,
  getRateLimitMax,
  getRateLimitWindowMs,
  getTrustProxy,
  isTokenRequired,
} from './config';
import { metricsBody, metricsRegistry, recordRequest } from './metrics';
import { getEvents } from './routes/events';
import type { DownloadQueueLike } from './routes/folder';
import { createFolderRouter } from './routes/folder';
import { createAuthMiddleware, createAuthorizer, isAllowedCorsOrigin } from './routes/http';
import { JSON_BODY_LIMIT_BYTES } from './routes/validation';
import videosRouter from './routes/videos';
import { isElasticsearchUnavailable } from './services/elasticsearchErrors';
import type { ElasticsearchWrites } from './services/elasticsearchService';
import {
  checkElasticsearchConnection,
  checkElasticsearchWrites,
  noteElasticsearchUnavailable,
} from './services/elasticsearchService';
import { getLibraryRevision } from './services/libraryState';
import { readApiToken } from './utils/apiToken';
import { logger } from './utils/logger';
import { describeError, LogThrottle } from './utils/logThrottle';

/** How long a /health probe trusts the previous Elasticsearch check */
const HEALTH_CACHE_TTL_MS = 5_000;

/** What the last /health probe found */
interface HealthCheck {
  checkedAt: number;
  esUp: boolean;
  writes: ElasticsearchWrites;
}

/**
 * Whether a probe may answer from the previous check. Only a healthy answer is
 * cached: while Elasticsearch is down, or refuses writes, every probe runs (a
 * refused connection is instant and silent), so the client sees the recovery
 * as soon as it happens instead of a stale answer for up to five seconds, the
 * cache's time to live (TTL, HEALTH_CACHE_TTL_MS).
 */
function isFreshHealthyCheck(check: HealthCheck | null, now: number): check is HealthCheck {
  return check?.esUp === true && check.writes !== 'refused' && now - check.checkedAt <= HEALTH_CACHE_TTL_MS;
}

export interface CreateAppOptions {
  /** Bearer token guarding /api; undefined means the API is open */
  apiToken?: string;
  /** Download queue to back /api/folder/queue* (defaults to the app instance) */
  downloadQueue?: DownloadQueueLike;
}

/**
 * The Docker healthcheck of the server image requests this path every 30 s.
 * A log line per probe buried the requests an operator reads the log for, so
 * a probe that answers 200 is counted in the metrics and left out of the log.
 * A probe that gets any other answer still gets a line.
 */
const LIVENESS_PATH = '/health/live';

/** One metrics sample per finished request, and one log line for all but a healthy liveness probe */
function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const requestId = randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  // Captured here, not read from `req.url` later: while a mounted router
  // handles the request Express rewrites `req.url` to the path inside the
  // mount, and `res.on('finish')` can still see that shortened form ("/search"
  // instead of "/api/videos/search").
  const requestPath = req.originalUrl.split('?')[0] ?? req.originalUrl;

  const start = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - start;
    // The route template ("/api/videos/:identifier/details") keeps the
    // cardinality bounded; unregistered paths collapse into "unmatched"
    // instead of a new series per URL (every filename would be one).
    const route = req.route?.path ?? 'unmatched';
    recordRequest(req.method, route, res.statusCode, durationMs);
    if (requestPath === LIVENESS_PATH && res.statusCode === 200) {
      return;
    }
    // The path, not the whole URL: a query string carries folder paths and
    // search phrases, and the log is where they would outlive the request.
    logger.info(`${req.method} ${requestPath} → ${res.statusCode} (${durationMs}ms) [${requestId}]`);
  });
  next();
}

/**
 * The browser's media reads: one thumbnail per result card, and one HTTP
 * Range request after another while the video player streams. They far
 * outnumber the API calls the rate limit is sized for, so they are not
 * counted against it; otherwise a long results page could use up the limit
 * and then fail to load its own thumbnails.
 *
 * Only a read that names its folder qualifies. Without `?folder=` the route
 * asks Elasticsearch where the file lives, and that lookup still counts. So
 * does a read that declares a body, which no img or video element sends: a
 * JSON-typed body goes through the JSON parser, and a malformed one ends up
 * in the error log, so any read with a body counts like an API call.
 *
 * The rate limiter also asks the access check for /api (createAuthorizer in
 * routes/http.ts, wired up in createApp), so a read that check refuses still
 * counts. There is no exemption by client address either: behind the dev
 * proxy, or behind any proxy on the same host without TRUST_PROXY, every
 * client arrives from the loopback address. At the app level `req.path` is
 * the whole path, `/api` included.
 */
function isMediaRead(req: Request): boolean {
  return (
    req.method === 'GET' &&
    req.path.startsWith('/api/videos/file/') &&
    typeof req.query.folder === 'string' &&
    hasNoBody(req)
  );
}

/** No Content-Type, no Transfer-Encoding and no Content-Length other than 0 */
function hasNoBody(req: Request): boolean {
  const length = req.headers['content-length'];
  return (
    req.headers['content-type'] === undefined &&
    req.headers['transfer-encoding'] === undefined &&
    (length === undefined || length === '0')
  );
}

/**
 * Host-header guard against DNS rebinding: a malicious domain can resolve to
 * 127.0.0.1, and the browser then sends its own Host header along — without
 * this check such a page could drive the local API like the real client.
 * Loopback hosts are always allowed; `extraHosts` (ALLOWED_HOSTS) extends
 * the list for LAN setups. Requests without a Host header (HTTP/1.0) pass.
 * The access check in routes/http.ts reads the ALLOWED_HOSTS part of this
 * list: on a request that arrives without the Sec-Fetch-Site header, it also
 * trusts a page whose Origin is on one of those hosts, on any port, unless
 * the name is a loopback one.
 */
function createHostGuard(extraHosts: readonly string[]): (req: Request, res: Response, next: NextFunction) => void {
  const allowed = new Set(['localhost', '127.0.0.1', '::1', ...extraHosts]);
  return (req, res, next) => {
    const rawHost = req.headers.host;
    if (rawHost === undefined) {
      next();
      return;
    }
    // Host may carry a port ("localhost:3000") and IPv6 brackets ("[::1]:8080")
    const host = rawHost.toLowerCase().startsWith('[')
      ? rawHost.toLowerCase().replace(/^\[(.*)\](:\d+)?$/, '$1')
      : rawHost.toLowerCase().replace(/:\d+$/, '');
    if (!allowed.has(host)) {
      res.status(403).json({ error: 'Forbidden', message: 'Unknown Host header' });
      return;
    }
    next();
  };
}

/**
 * A stopped Elasticsearch fails every request that touches it, and each failure
 * used to print a multi-level stack. The compact line is throttled, because the
 * status page, the channel list, every search and the health poll all fail at
 * once and one line says it. Exported so a test can start a fresh window.
 */
export const elasticsearchUnavailableThrottle = new LogThrottle(30_000);

/**
 * Safety net for anything a handler did not catch itself. Express 5 forwards
 * rejected async handlers here, so the boilerplate `try/catch + sendError`
 * blocks are gone: a 500 now looks the same everywhere and the full error
 * lands in the log with its route.
 *
 * The response body is generic on purpose: `error.message` may carry file
 * paths, tokens or library internals that must not leak to the client.
 *
 * An unreachable Elasticsearch is the one exception. It is not a bug, it is a
 * dependency the operator can see to, so it answers 503 with a code the client
 * translates, and the log keeps one line instead of a stack per request.
 */
export function errorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error); // streaming response (SSE, sendFile) — let Express tear it down
    return;
  }
  if (isElasticsearchUnavailable(error)) {
    // The health probe runs on its own client: tell the service a request
    // failed, so a later successful probe knows to rebuild the long-lived one
    noteElasticsearchUnavailable();
    if (elasticsearchUnavailableThrottle.shouldLog()) {
      logger.warn(
        `Elasticsearch unreachable during ${req.method} ${req.path}: ${describeError(error)} (further failures log once per 30s)`,
      );
    }
    const unavailableBody: ApiError = {
      error: 'Elasticsearch is not reachable',
      code: 'elasticsearch_unavailable',
    };
    res.status(503).json(unavailableBody);
    return;
  }
  logger.error(`Unhandled error in ${req.method} ${req.path} [${String(res.locals.requestId)}]:`, error);
  const body: ApiError = { error: 'Internal server error' };
  res.status(500).json(body);
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();

  // No ETags for `res.json`: an API answer is per-request state, not a
  // representation to revalidate. Express answered the browser's conditional
  // polls with `304 Not Modified` and no body, and `fetch` reports a 304 as
  // `ok: false`, so the client showed "could not load the queue" while the
  // queue was healthy. File responses keep their own `Cache-Control` and
  // `Last-Modified`, which is what the player and the thumbnails rely on.
  app.set('etag', false);

  // The rate limit below counts per client IP. Behind a reverse proxy every
  // request carries the proxy's address unless the hops are declared, and then
  // Express reads X-Forwarded-For instead. Off by default: an undeclared proxy
  // is safer than a header a client can spoof.
  const trustProxy = getTrustProxy();
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy);
  }

  const extraCorsOrigins = getCorsOrigins();
  const extensionOrigins = getExtensionOrigins();
  const allowedHosts = getAllowedHosts();

  // One access check for the two places that need it: the middleware on /api
  // and /metrics below, and the rate limit, which must not skip counting a
  // read that the middleware refuses. ALLOWED_HOSTS also lists the hosts
  // whose pages the check trusts when the browser sends a request without the
  // Sec-Fetch-Site header.
  const authorize = createAuthorizer(readApiToken(options.apiToken), isTokenRequired(), {
    extraOrigins: extraCorsOrigins,
    extensionOrigins,
    allowedHosts,
  });

  // DNS-rebinding guard first — every request pays the Host check
  app.use(createHostGuard(allowedHosts));

  app.use(helmet());

  // Broad-but-bounded rate limit: stops runaway scripts and the browser tab
  // from hammering the server; the queue poll (1.5 s) stays far below it.
  // The file route stays behind the limiter as well. A media read
  // (isMediaRead) is left out of the count only when the access check allows
  // it, so a request with a guessed token is still counted, and so is a file
  // read that has to ask Elasticsearch for its folder. Mounting the file route
  // ahead of the limiter would stop counting both.
  app.use(
    rateLimit({
      windowMs: getRateLimitWindowMs(),
      limit: getRateLimitMax(),
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many requests' },
      skip: (req) => isMediaRead(req) && authorize(req).allowed,
    }),
  );

  // Only browsers are subject to CORS; requests without an Origin header
  // (curl, the server itself) go through untouched.
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, origin === undefined || isAllowedCorsOrigin(origin, extraCorsOrigins, extensionOrigins));
      },
    }),
  );
  app.use(express.json({ limit: JSON_BODY_LIMIT_BYTES }));
  app.use(requestLogger);

  // /health and /health/live stay public; /metrics and everything else are
  // behind the token when set (metrics leak route cardinality and OpenAI
  // cost counters). REQUIRE_API_TOKEN closes open mode entirely.
  const auth = createAuthMiddleware(authorize);
  app.use('/api', auth);
  app.use('/metrics', auth);

  // The API is live state the pages poll, so browsers must not serve it from a
  // cache between polls. Route handlers that serve content with a longer life
  // (thumbnails, videos) set their own Cache-Control and win by being later.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // The library-change stream, mounted ahead of the routers below: it never
  // ends on its own, so it must not be matched by anything that answers first.
  app.get('/api/events', getEvents);

  app.use('/api/videos', videosRouter);
  // /api/status, /api/folder/* (config, list.json, download queue)
  app.use('/api', createFolderRouter(options.downloadQueue));

  // Readiness probe: also tells the extension's "Test connection" (pl:
  // "Test połączenia") whether
  // the whole stack (Elasticsearch included) is healthy. The ES check is
  // cached for a few seconds so a polling dashboard does not ping ES per hit.
  let healthCache: HealthCheck | null = null;
  const healthHandler: RequestHandler = async (_req, res) => {
    const now = Date.now();
    if (!isFreshHealthyCheck(healthCache, now)) {
      const esUp = await checkElasticsearchConnection();
      // A ping proves the cluster answers, not that it accepts writes. When
      // its disk is nearly full, Elasticsearch puts a write block on its
      // indices: search keeps working, but no new download gets indexed. A
      // cluster that is down has no blocks to ask about.
      healthCache = { checkedAt: now, esUp, writes: esUp ? await checkElasticsearchWrites() : 'unknown' };
    }
    const { esUp, writes } = healthCache;
    const body: HealthResponse = {
      status: esUp ? 'ok' : 'degraded',
      elasticsearch: esUp ? 'ok' : 'down',
      // The library this answer was built at, so a client can tell a stale page
      // from a current one without reading the folder list
      revision: getLibraryRevision(),
      // Still a 200: reads work, and a 503 would make the client show its outage banner
      ...(writes === 'refused' ? { writes } : {}),
    };
    res.status(esUp ? 200 : 503).json(body);
  };
  app.get('/health', healthHandler);
  // The browser reaches the API through the dev proxy and nginx, both of which
  // forward /api only: the UI asks here, the extension keeps using /health.
  app.get('/api/health', healthHandler);

  // Liveness probe: the process answers — no dependencies involved
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', metricsRegistry.contentType);
    res.end(await metricsBody());
  });

  // Unknown paths answer JSON like the rest of the API (Express' default
  // would be an HTML 404 page)
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(errorHandler);

  return app;
}
