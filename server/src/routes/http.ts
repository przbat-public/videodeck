import { timingSafeEqual } from 'node:crypto';
import type { ApiError } from '@videodeck/shared/api';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../utils/logger';
import { errnoCode, isRecord, readString } from '../utils/objectUtils';

// Generic narrowers live in utils/objectUtils.ts (services use them too);
// re-exported here so route code keeps a single `./http` import surface.
export { errnoCode, isRecord, readString };

/** Path-parameter type of routes without `:params` */
export type NoParams = Record<string, never>;

/**
 * Route handler with typed path params (`Params`) and JSON response body
 * (`Res`, or an `ApiError` on failure). The request body stays `unknown` and
 * the query keeps Express' `ParsedQs`: both come from the network and must be
 * narrowed (see the `read*` helpers) before use.
 */
export type RouteHandler<Params, Res> = (
  req: Request<Params, Res | ApiError, unknown>,
  res: Response<Res | ApiError>,
) => Promise<void> | void;

/** JSON object body of a request; an empty object for anything else */
export function readBody(req: { body: unknown }): Record<string, unknown> {
  return isRecord(req.body) ? req.body : {};
}

/**
 * Error response for a caught failure. The underlying `cause.message` is
 * logged, never sent: ENOENT messages carry absolute folder paths and
 * yt-dlp stderr tails can contain internal details — the same reason the
 * central error handler returns a generic 500 body.
 */
export function sendError<Res>(res: Response<Res | ApiError>, status: number, error: string, cause: unknown): void {
  logger.error(`${error}:`, cause instanceof Error ? cause.message : String(cause));
  res.status(status).json({ error });
}

/**
 * Whether a browser origin may call the API. Defaults: the local dev client
 * (localhost/127.0.0.1 on the known dev ports) and Chrome extensions (the
 * extension's background worker sends `Origin: chrome-extension://<id>`);
 * `extraOrigins` extends the list (CORS_ORIGINS env).
 *
 * Extension origins are open by default (unpacked dev extensions get a fresh
 * id per load). When `extensionOrigins` is set (EXTENSION_ORIGINS env), only
 * the exact listed ids are accepted.
 */
export function isAllowedCorsOrigin(
  origin: string,
  extraOrigins: readonly string[] = [],
  extensionOrigins: readonly string[] | undefined = undefined,
): boolean {
  if (extraOrigins.includes(origin)) {
    return true;
  }
  // Open-mode safety: any page served from ANY localhost port would be
  // same-site and could drive the API, so only the known client ports are
  // trusted. Other ports go through CORS_ORIGINS.
  if (/^https?:\/\/(localhost|127\.0\.0\.1):(3000|4173|5173)$/.test(origin)) {
    return true;
  }
  if (origin.startsWith('chrome-extension://')) {
    return extensionOrigins === undefined || extensionOrigins.includes(origin);
  }
  return false;
}

/** Constant-time comparison of a provided token against the configured one */
function tokenMatches(provided: string, expected: string): boolean {
  // No hashing: both sides are padded into equal-length buffers so
  // timingSafeEqual never leaks the configured token's length.
  const providedBytes = Buffer.from(provided, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  const length = Math.max(providedBytes.length, expectedBytes.length, 1);
  const providedBuffer = Buffer.alloc(length);
  const expectedBuffer = Buffer.alloc(length);
  providedBytes.copy(providedBuffer);
  expectedBytes.copy(expectedBuffer);
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Origins and hosts that may drive the API from a browser context, beyond
 * the built-in local client list: `CORS_ORIGINS`, the exact extension ids
 * when set, and the `ALLOWED_HOSTS` names. A page on an `ALLOWED_HOSTS` host
 * is trusted only on a request the browser sends without a `Sec-Fetch-Site`
 * header.
 */
export interface AuthMiddlewareOptions {
  extraOrigins?: readonly string[];
  extensionOrigins?: readonly string[] | undefined;
  allowedHosts?: readonly string[];
}

/** The request's Origin header, or an empty string when it has none */
function readOrigin(req: Request): string {
  const origin = req.headers.origin;
  return typeof origin === 'string' ? origin : '';
}

/** Names that, in an Origin, mean a page on the browser's own machine */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * A hostname lowercased, without the brackets an IPv6 address carries in a
 * URL and without a trailing dot: a host name may end in one, and
 * `nas.local.` names the same host as `nas.local`
 */
function bareHostname(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
}

/** The name in a Host-style value ("nas.local:3000", "[::1]:8080"), as bareHostname gives it */
function hostnameOf(authority: string): string {
  return bareHostname(authority.replace(/:\d+$/, ''));
}

/**
 * The address (host and port) the browser used for this request: the first
 * X-Forwarded-Host value if there is one (nginx passes on the Host header it
 * received), else the Host header.
 *
 * The forwarded value counts only when its host name, ignoring a trailing
 * dot, is one the Host check in app.ts accepts: a loopback name or an
 * ALLOWED_HOSTS entry. The reason is DNS rebinding, where an attacker's
 * domain is made to resolve to this server's address so that the attacker's
 * page can call the API from the visitor's browser. The Host check in app.ts
 * refuses such a page by its name, but a proxy that replaces Host with an
 * address of its own hides that name from the check. Without this rule the
 * page would then pass here, because its Origin names the same host as the
 * forwarded value.
 *
 * When the forwarded name is not trusted, the answer is an empty string, not
 * the Host header: behind such a proxy, Host is the proxy's own upstream
 * address, and there an Origin on a loopback address is a page on the
 * visitor's own machine.
 *
 * This reads the raw headers, never `req.host`, so TRUST_PROXY cannot change
 * the answer. Once its domain resolves to this server, a rebinding page is
 * same-origin with the API and may set X-Forwarded-Host to anything. That
 * does not help it: the value counts only for a trusted name, and the Origin,
 * which the page cannot choose, must then name that same address.
 */
function requestAuthority(req: Request, allowedHosts: readonly string[]): string {
  const header = readString(req.headers['x-forwarded-host']);
  if (header === undefined) {
    return (req.headers.host ?? '').toLowerCase();
  }
  const forwarded = header.split(',')[0]?.trim().toLowerCase() ?? '';
  const name = hostnameOf(forwarded);
  const known = LOOPBACK_HOSTNAMES.has(name) || allowedHosts.some((allowed) => bareHostname(allowed) === name);
  return known ? forwarded : '';
}

/**
 * Whether a browser request without the `Sec-Fetch-Site` header may go on,
 * judged by its Origin. Browsers leave that header out when the address is
 * plain HTTP and not loopback, which is how a deploy on the local network
 * (LAN) is reached. For such a request:
 * - no Origin passes (curl, the server itself, a same-origin GET), and the
 *   token decides;
 * - `null` or an Origin that does not parse is refused;
 * - a trusted origin passes (the dev clients, `CORS_ORIGINS`, the allowed
 *   extension ids);
 * - an Origin naming the address the browser used (requestAuthority) passes:
 *   the UI's own page;
 * - an Origin on an `ALLOWED_HOSTS` host passes on any port, unless the name
 *   is a loopback one, which in an Origin means the browser's own machine.
 */
export function isTrustedUnmarkedOrigin(
  origin: string,
  authority: string,
  options: AuthMiddlewareOptions = {},
): boolean {
  if (origin === '') {
    return true;
  }
  if (origin === 'null') {
    return false;
  }
  if (isAllowedCorsOrigin(origin, options.extraOrigins ?? [], options.extensionOrigins)) {
    return true;
  }
  const url = URL.parse(origin);
  if (url === null) {
    return false;
  }
  if (url.host === authority) {
    return true;
  }
  const hostname = bareHostname(url.hostname);
  return (
    !LOOPBACK_HOSTNAMES.has(hostname) && (options.allowedHosts ?? []).some((host) => bareHostname(host) === hostname)
  );
}

/** What the access check for /api answers a request: let it through, or refuse it with this status and body */
export type AuthDecision = { allowed: true } | { allowed: false; status: 401 | 403; body: ApiError };

/** The access check's decision for one request, taken from its headers alone */
export type Authorizer = (req: Request) => AuthDecision;

const ALLOWED: AuthDecision = { allowed: true };

function refuse(status: 401 | 403, error: string, message: string): AuthDecision {
  return { allowed: false, status, body: { error, message } };
}

const UNMARKED_ORIGIN_REFUSAL =
  'Requests from another origin are not allowed. List its host in ALLOWED_HOSTS or the origin in CORS_ORIGINS.';

/** An extension is refused only when EXTENSION_ORIGINS is set without its id */
const EXTENSION_ORIGIN_REFUSAL = 'Requests from this extension are not allowed. List its origin in EXTENSION_ORIGINS.';

/** No ALLOWED_HOSTS entry lets in a page on a loopback address, so only CORS_ORIGINS can */
const LOOPBACK_ORIGIN_REFUSAL =
  'Requests from a page on localhost or another loopback address are not allowed. List its origin in CORS_ORIGINS.';

/** isTrustedUnmarkedOrigin refuses `null` before it reads any list, so no setting lets one in */
const NULL_ORIGIN_REFUSAL = 'Requests from an opaque origin (null) are not allowed.';

/**
 * The refusal message for a request without the `Sec-Fetch-Site` header. It
 * names the setting that would let the request's Origin in, or no setting for
 * an opaque (`null`) Origin, which no setting lets in
 */
function unmarkedRefusal(origin: string): string {
  if (origin === 'null') {
    return NULL_ORIGIN_REFUSAL;
  }
  if (origin.startsWith('chrome-extension://')) {
    return EXTENSION_ORIGIN_REFUSAL;
  }
  const hostname = URL.parse(origin)?.hostname;
  return hostname !== undefined && LOOPBACK_HOSTNAMES.has(bareHostname(hostname))
    ? LOOPBACK_ORIGIN_REFUSAL
    : UNMARKED_ORIGIN_REFUSAL;
}

/**
 * The refusal a browser request gets because of where it comes from, or null
 * when its origin is acceptable. The `Sec-Fetch-Site` header is read first:
 * `cross-site` is refused whatever the Origin, and `same-site` is refused
 * when the Origin is not a trusted origin (the dev clients, `CORS_ORIGINS`,
 * the allowed extension ids). A request without the header is judged by its
 * Origin (isTrustedUnmarkedOrigin). `same-origin` and `none` pass.
 */
function refuseByOrigin(req: Request, options: AuthMiddlewareOptions): AuthDecision | null {
  const site = req.headers['sec-fetch-site'];
  const origin = readOrigin(req);
  if (site === 'cross-site') {
    return refuse(403, 'Forbidden', 'Cross-site requests are not allowed.');
  }
  if (site === 'same-site' && !isAllowedCorsOrigin(origin, options.extraOrigins ?? [], options.extensionOrigins)) {
    return refuse(
      403,
      'Forbidden',
      'Requests from another origin on this host are not allowed. List yours in CORS_ORIGINS.',
    );
  }
  if (
    site === undefined &&
    !isTrustedUnmarkedOrigin(origin, requestAuthority(req, options.allowedHosts ?? []), options)
  ) {
    return refuse(403, 'Forbidden', unmarkedRefusal(origin));
  }
  return null;
}

/**
 * The access check for /api. createAuthMiddleware answers requests with its
 * decision, and the rate limit in app.ts asks it before it leaves a media
 * read out of the count, so the two cannot disagree on which requests get
 * through.
 *
 * Browser requests are judged by the `Sec-Fetch-Site` header first, in every
 * mode:
 * - `cross-site` is refused outright. A token does not change that: the nginx
 *   side injects the token into everything it proxies, so a request carrying
 *   it may still come from a page the operator never trusted.
 * - `same-site` (another port or subdomain on this host) is refused unless the
 *   `Origin` is on the trusted list, which is the local dev clients plus
 *   `CORS_ORIGINS` and the allowed extension ids.
 * - no `Sec-Fetch-Site` header at all, which is what a browser sends to a
 *   plain-HTTP address that is not loopback: the `Origin` decides
 *   (isTrustedUnmarkedOrigin). This way a foreign page cannot send a write
 *   to a deploy on the local network (LAN) with the token that nginx adds. A
 *   link or an image sends no Origin, and its GET goes on to the token
 *   check, like a request from curl.
 *
 * A request without an Origin (curl, the server itself) goes on to the token
 * check.
 *
 * With a configured token every remaining request needs
 * `Authorization: Bearer <token>` (the Chrome extension sends it from its
 * options). With `requireToken` the open mode below is disabled entirely.
 * Without a token the API stays open for non-browser clients and for the local
 * web client.
 *
 * docs/API.md (section Browser requests) and README.md draw this decision as a
 * diagram.
 */
export function createAuthorizer(
  token: string | undefined,
  requireToken = false,
  options: AuthMiddlewareOptions = {},
): Authorizer {
  return (req) => {
    const refusal = refuseByOrigin(req, options);
    if (refusal !== null) {
      return refusal;
    }

    if (token) {
      const header = req.headers.authorization;
      const provided = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      return tokenMatches(provided, token) ? ALLOWED : refuse(401, 'Unauthorized', 'Missing or invalid API token');
    }

    if (requireToken) {
      return refuse(401, 'Unauthorized', 'REQUIRE_API_TOKEN is set and API_TOKEN is missing');
    }

    return ALLOWED;
  };
}

/** Middleware for /api and /metrics: passes on what `authorize` allows, and answers with its refusal otherwise */
export function createAuthMiddleware(authorize: Authorizer): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    const decision = authorize(req);
    if (decision.allowed) {
      next();
      return;
    }
    res.status(decision.status).json(decision.body);
  };
}
