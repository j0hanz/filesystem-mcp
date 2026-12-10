import {
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidation,
  localhostOriginValidation,
  originValidation,
} from '@modelcontextprotocol/express';
import {
  isJsonContentType,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  ProtocolErrorCode,
  resourceUrlFromServerUrl,
  validateOriginHeader,
} from '@modelcontextprotocol/server';

import { createHash, timingSafeEqual } from 'node:crypto';

import express from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';

import { getRootBoundary, parseEnvInt, parseTrueEnvFlag } from '../core/config.ts';
import { ErrorCode, formatUnknownErrorMessage, FsError } from '../core/errors.ts';
import { Logger } from '../core/observability.ts';
import { getMaxInboundMessageBytes, MIB, splitCsvList } from '../core/util.ts';
import type { RuntimeConfig } from './shared.ts';
import { jsonRpcError } from './shared.ts';

const MAX_BEARER_TOKEN_LENGTH = 4096;

/**
 * JSON-RPC's server-defined error range. No SDK enum maps to "Unauthorized" or
 * "Rate limit exceeded", both of which this module refuses before any handler
 * has parsed a request.
 */
const JSONRPC_SERVER_ERROR = -32000;

/**
 * The one way an HTTP refusal goes out — this module's pre-handler rejections
 * and `http.ts`'s route-level ones. The envelope itself is `jsonRpcError` in
 * `shared.ts`, so the stdio leg sends the same literal; this wrapper owns only
 * what HTTP adds on top.
 *
 * `headers` carries what a particular refusal owes the client on top of the
 * JSON content type — `WWW-Authenticate` on a 401, `Retry-After` on a 429.
 * Goes out through `res.json` so every refusal keeps the `charset=utf-8` and
 * `Content-Length` a hand-rolled `writeHead`/`end` pair drops.
 */
export function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
  headers: Record<string, string> = {},
): void {
  res
    .status(status)
    .set(headers)
    .json(jsonRpcError(code, message, id));
}

/**
 * Pure HTTP auth and binding policy. Holds no state; all functions are
 * directly testable without spinning up a server.
 */
export function isLoopbackHttpHost(host: string): boolean {
  const normalizedHost = host.trim().toLowerCase();
  return (
    normalizedHost === '127.0.0.1' ||
    normalizedHost === 'localhost' ||
    normalizedHost === '[::1]' ||
    normalizedHost === '::1'
  );
}

/** `host` as it goes in a URL: a bare IPv6 address needs brackets. */
export function formatHttpHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** A bind to every interface. Clients never send `Host: 0.0.0.0`, so this bind
 * cannot derive its allowed-host set from itself. */
function isWildcardHttpHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::';
}

/**
 * True if `origin` (a raw `Origin` request header) may have
 * `Access-Control-Allow-Origin` reflected. `allowedHostnames` is the same
 * hostname-form list `originValidation` receives in `http.ts`, and
 * the check is the SDK's own `validateOriginHeader`, so reflection matches
 * admission: the SDK gate runs first and answers 403 to any Origin outside
 * that list — localhost included once `FS_ALLOWED_ORIGINS` replaces the
 * loopback default. An empty list (an all-blank `FS_ALLOWED_ORIGINS`) mounts no
 * `allowedOrigins`: a loopback bind keeps the SDK's localhost default, which
 * this reuses, but a concrete or wildcard bind then mounts no Origin gate at
 * all, so there admission is wider than reflection — which fails safe, since
 * the browser still blocks an unreflected response. An empty header is never
 * reflected — the SDK treats an
 * absent `Origin` as allowed, which is right for admission but not for echoing.
 */
export function isOriginAllowed(origin: string, allowedHostnames: readonly string[]): boolean {
  const allowed = allowedHostnames.length > 0 ? [...allowedHostnames] : localhostAllowedOrigins();
  return origin !== '' && validateOriginHeader(origin, allowed).ok;
}

export function validateBearerAuthorization(
  apiKey: string,
  authHeader: unknown,
): authHeader is string {
  // The scheme name is case-insensitive (RFC 9110, section 11.1).
  if (typeof authHeader !== 'string' || !/^bearer /iu.test(authHeader)) {
    return false;
  }
  const userKey = authHeader.slice('Bearer '.length).trim();
  const normalizedApiKey = apiKey.trim();
  if (userKey.length > MAX_BEARER_TOKEN_LENGTH || normalizedApiKey.length === 0) {
    return false;
  }

  // Pure: hash per call. createHash is negligible next to the timingSafeEqual
  // already done per request, and avoiding module-level cache state keeps this
  // testable without post-import env-mutation footguns.
  const expectedHash = createHash('sha256').update(normalizedApiKey).digest();
  const actualHash = createHash('sha256').update(userKey).digest();
  return timingSafeEqual(expectedHash, actualHash);
}

function isSecureApiKey(key: string | undefined): boolean {
  return typeof key === 'string' && key.trim().length >= 16;
}

/**
 * Refuse to bind to a non-loopback host without an API key. Throws on
 * policy violation; returns silently when allowed.
 */
export function assertHttpBindingPolicy(host: string, apiKey: string | undefined): void {
  if (isLoopbackHttpHost(host)) {
    if (apiKey !== undefined && !isSecureApiKey(apiKey)) {
      throw new FsError(
        ErrorCode.PERMISSION_DENIED,
        'The API key (--api-key / FS_API_KEY) is insecure: it needs at least 16 characters.',
      );
    }
    return;
  }
  if (isSecureApiKey(apiKey)) return;
  throw new FsError(
    ErrorCode.PERMISSION_DENIED,
    `Refusing to bind HTTP server to non-loopback host '${host}' without an API key of at least 16 characters. Set --api-key or FS_API_KEY.`,
  );
}

/**
 * The Host header values this bind accepts. `FS_ALLOWED_HOSTS` wins
 * when set; otherwise a loopback bind takes the whole localhost hostname set (a
 * client dialing http://localhost:<port> sends `Host: localhost`, which a bare
 * ['127.0.0.1'] list would 403), a wildcard bind takes none, and a concrete
 * non-loopback bind takes itself. An empty result means no Host validation is
 * mounted — only reachable under FS_ALLOW_UNRESTRICTED_HOSTS=1.
 */
export function resolveAllowedHosts(
  httpHost: string,
  allowedHostsEnv: string | undefined,
): string[] {
  const configured = splitCsvList(allowedHostsEnv);
  if (configured.length > 0) return configured;
  if (isLoopbackHttpHost(httpHost)) return localhostAllowedHostnames();
  if (isWildcardHttpHost(httpHost)) return [];
  return [httpHost];
}

/**
 * Express's `trust proxy` setting from `FS_TRUST_PROXY`: the reverse proxy's
 * address (IP, CIDR, comma list, or an Express name such as `loopback`),
 * passed through for Express to compile. Hop counts and true/false are
 * refused: they trust `X-Forwarded-For` from whatever peer connects, so a
 * client reaching the server directly could forge its IP and get a fresh
 * rate-limit bucket per request (GHSA-f423-gwmw-6wwh). `undefined` means the
 * env var was unset or blank — leave Express's default (disabled) in place.
 */
export function resolveTrustProxySetting(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!Number.isNaN(Number(trimmed)) || /^(true|false)$/i.test(trimmed)) {
    throw new FsError(
      ErrorCode.INVALID_INPUT,
      `FS_TRUST_PROXY no longer accepts a hop count or true/false ('${trimmed}'), because a hop count trusts X-Forwarded-For from any client. Set it to the proxy address, such as FS_TRUST_PROXY=loopback or FS_TRUST_PROXY=10.0.0.5. Unset it if there is no proxy.`,
    );
  }
  return trimmed;
}

/**
 * Refuse to bind a wildcard host (`0.0.0.0` / `::`) without an explicit
 * `FS_ALLOWED_HOSTS` list. Clients never send `Host: 0.0.0.0`, so
 * defaulting the allowed-host set to the wildcard string would reject all real
 * traffic. Operators who accept the risk can set
 * `FS_ALLOW_UNRESTRICTED_HOSTS=1` to restore warn-and-bind.
 * Loopback and concrete non-loopback hosts are unaffected.
 */
export function assertHttpHostPolicy(
  host: string,
  allowedHosts: readonly string[],
  allowUnrestricted: boolean,
): void {
  if (isLoopbackHttpHost(host)) return;
  // concrete non-loopback: Host validated against the bind host.
  if (!isWildcardHttpHost(host)) return;
  if (allowUnrestricted) return;
  if (allowedHosts.length > 0) return;
  throw new FsError(
    ErrorCode.PERMISSION_DENIED,
    `Refusing to bind wildcard host '${host}' without FS_ALLOWED_HOSTS. Set it to the hostnames clients send, or set FS_ALLOW_UNRESTRICTED_HOSTS=true to accept the risk.`,
  );
}

// ─── Endpoint policy ───────────────────────────────────────────────────────────

/**
 * The HTTP endpoint's startup choices, settled once. Host and API key come from
 * the RuntimeConfig the CLI built; the rest are env-only and, having no flag,
 * are not Settings (ADR-017 amendment).
 */
export interface EndpointPolicy {
  readonly httpHost: string;
  readonly apiKey: string | undefined;
  /** Empty means no Host validation: only reachable under FS_ALLOW_UNRESTRICTED_HOSTS. */
  readonly allowedHosts: readonly string[];
  readonly allowedOriginHostnames: readonly string[];
  readonly publicUrl: string | undefined;
  readonly rateLimitRpm: number;
  readonly trustProxy: string | undefined;
}

/**
 * Read the endpoint's env once and run the bind checks, before any server state
 * exists. Throws on a refused bind; logs the startup warnings.
 */
export function resolveEndpointPolicy(config: RuntimeConfig): EndpointPolicy {
  const httpHost = config.httpHost ?? '127.0.0.1';
  const { apiKey } = config;
  assertHttpBindingPolicy(httpHost, apiKey);
  if (apiKey === undefined) {
    Logger.warn(
      '[HTTP] No API key set: any local user or process can call this server and approve its own access grants. Set FS_API_KEY, and use --root-boundary to limit grants.',
    );
  } else if (!isLoopbackHttpHost(httpHost) && getRootBoundary() === undefined) {
    Logger.warn(
      '[HTTP] Listening beyond loopback with no root boundary: any client holding the API key can approve its own access grants and add folders. Set --root-boundary to limit grants.',
    );
  }
  const allowedHosts = resolveAllowedHosts(httpHost, process.env['FS_ALLOWED_HOSTS']);
  assertHttpHostPolicy(
    httpHost,
    allowedHosts,
    parseTrueEnvFlag(process.env['FS_ALLOW_UNRESTRICTED_HOSTS'], 'FS_ALLOW_UNRESTRICTED_HOSTS'),
  );
  // Validated with the other bind policy, before any server state exists.
  const trustProxy = resolveTrustProxySetting(process.env['FS_TRUST_PROXY']);
  if (allowedHosts.length === 0) {
    Logger.warn(
      '[HTTP] FS_ALLOW_UNRESTRICTED_HOSTS is set: binding globally without Host validation.',
    );
  }
  return {
    httpHost,
    apiKey,
    allowedHosts,
    allowedOriginHostnames: computeAllowedOriginHostnames(process.env['FS_ALLOWED_ORIGINS']),
    publicUrl: process.env['FS_PUBLIC_URL'],
    // Unconditional: the spec's rate-limit MUST is not scoped to authenticated
    // binds. A keyless bind is loopback-only, so the cap is looser, not absent.
    rateLimitRpm: parseEnvInt('FS_RATE_LIMIT_RPM', apiKey ? 120 : 6_000, 1, 100_000),
    trustProxy,
  };
}

// ─── Protected-resource discovery (RFC 9728 / RFC 6750) ──────────────────────

/**
 * This server is a resource server with no authorization server: `FS_API_KEY` is a
 * static secret the operator hands out of band, not an issued token. So the
 * metadata document deliberately omits `authorization_servers` — RFC 9728 §2
 * makes it optional, and its absence is the accurate statement that a token
 * cannot be obtained from an endpoint. `mcpAuthMetadataRouter` from
 * `@modelcontextprotocol/express` is the tool for the IdP-backed case: it
 * requires RFC 8414 authorization-server metadata, and inventing an issuer with
 * endpoints that answer nothing would send clients into a flow that cannot
 * complete. Adopt it if this ever moves to a real IdP.
 *
 * What discovery buys here: a client hitting 401 learns the resource identifier
 * and that the credential goes in the Authorization header, instead of a bare
 * challenge plus a 404 on the well-known path.
 */
export function protectedResourceUrl(
  req: Request,
  hostValidated: boolean,
  configured: string | undefined,
): URL | null {
  if (configured) {
    const parsed = URL.parse(configured);
    // RFC 8707 §2: a resource indicator must not carry a fragment.
    if (parsed) return resourceUrlFromServerUrl(parsed);
    Logger.warn(
      `[HTTP] FS_PUBLIC_URL is not a valid URL: ${configured}. Using the Host header instead.`,
    );
  }
  // With no Host validator mounted (FS_ALLOW_UNRESTRICTED_HOSTS=1)
  // the Host header is attacker-controlled, and naming a resource from it would
  // publish an identifier the operator does not own. Answer with nothing instead.
  if (!hostValidated) return null;
  const host = req.headers.host ?? '127.0.0.1';
  return URL.parse(`${req.secure ? 'https' : 'http'}://${host}/mcp`);
}

/**
 * RFC 6750 §3: a request with no credentials gets a bare challenge, while one
 * that presented something invalid gets `error="invalid_token"`. Clients use
 * the difference to tell "you must authenticate" from "your token is wrong".
 */
function buildAuthChallenge(
  req: Request,
  hasCredentials: boolean,
  hostValidated: boolean,
  publicUrl: string | undefined,
): string {
  const resource = protectedResourceUrl(req, hostValidated, publicUrl);
  const params: string[] = [];
  if (resource) {
    params.push(`resource_metadata="${getOAuthProtectedResourceMetadataUrl(resource)}"`);
  }
  if (hasCredentials) {
    params.push('error="invalid_token"', 'error_description="Invalid or expired bearer token"');
  }
  // A bare `Bearer` is a complete challenge; avoid emitting a trailing space.
  return params.length > 0 ? `Bearer ${params.join(', ')}` : 'Bearer';
}

/**
 * Express middleware: when `apiKey` is set, require a matching bearer token.
 * No key set = open access (loopback dev mode). `apiKey` is captured once per
 * app setup (passed in from startHttpServer) so the middleware and
 * assertHttpBindingPolicy share one source of truth.
 *
 * `requireBearerAuth` + `verifyAccessToken` from `@modelcontextprotocol/express`
 * is the tool for verifier-backed tokens; this middleware stays hand-rolled
 * because the credential is a static operator key with no verifier, the 401 body
 * must stay a JSON-RPC envelope, and the RFC 6750 bare-vs-`invalid_token`
 * challenge split is implemented here. Adopt `requireBearerAuth` if this ever
 * verifies issued tokens.
 */
export function bearerAuthMiddleware(
  apiKey: string | undefined,
  hostValidated: boolean,
  publicUrl?: string,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!apiKey) {
      next();
      return;
    }
    const authHeader = req.headers.authorization;
    if (isSecureApiKey(apiKey) && validateBearerAuthorization(apiKey, authHeader)) {
      // Forward the validated caller to the SDK pipeline: toNodeHandler reads
      // req.auth and passes it as the handler's pass-through authInfo, which the
      // per-request factory receives on ctx.http.
      // `req.auth` is typed by @modelcontextprotocol/express's Request augmentation.
      // `expiresAt` is deliberately omitted: a static API key has no expiry and
      // there is no `exp` claim or introspection response to read one from.
      // Populate it from the token if this ever moves to issued tokens.
      // A future issued-token verifier MUST stamp the authenticated user's
      // subject into `authInfo.extra.sub`: confirmation rounds seal to that
      // subject (roundCallerOf in core/input-required.ts), so two users of one
      // client cannot share an approval.
      const presented = authHeader.slice('Bearer '.length).trim();
      req.auth = {
        token: presented,
        clientId: 'api-key',
        scopes: [],
      };
      next();
      return;
    }
    sendJsonRpcError(res, 401, JSONRPC_SERVER_ERROR, 'Unauthorized', null, {
      'WWW-Authenticate': buildAuthChallenge(
        req,
        req.headers.authorization !== undefined,
        hostValidated,
        publicUrl,
      ),
    });
  };
}

/**
 * Env-derived CORS origins (hostname-form, no scheme/port — matches the SDK
 * app's `allowedOrigins` consumer). Defaults to the SDK's loopback hostname set
 * so loopback browser clients keep working; operators set
 * `FS_ALLOWED_ORIGINS` to allow remote clients on non-loopback
 * binds. An unset or empty value falls back to those defaults; an all-blank
 * value is a configured but empty list, unlike `resolveAllowedHosts`, which
 * reads an all-blank `FS_ALLOWED_HOSTS` as unset. The same set is consulted by corsMiddleware
 * so a remote origin is reflected end-to-end in Access-Control-Allow-Origin.
 */
export function computeAllowedOriginHostnames(originsEnv: string | undefined): string[] {
  // Truthiness, not list length: an all-blank value (" , ") is a configured but
  // empty allow-list — no remote origin is reflected, and a non-loopback bind
  // then mounts no SDK Origin gate (see isOriginAllowed) — while an unset or ""
  // value falls back to the loopback defaults.
  return originsEnv ? splitCsvList(originsEnv) : localhostAllowedOrigins();
}

/** Mounted at the `/mcp` prefix: every response — not just the OPTIONS preflight —
 * carries `Access-Control-Allow-Origin` for an Origin {@link isOriginAllowed}
 * accepts (no wildcard fallback), and the
 * preflight answers only the exact endpoint. Reflection must happen here
 * because the SDK's `originValidation` gate only decides which Origins
 * are accepted, it never sets `Access-Control-Allow-Origin` on the actual
 * response, so without this a browser client would pass preflight and then
 * have the POST response body blocked by CORS. Mounted at a prefix, Express
 * rewrites `req.url` to the remainder, so `req.path` is mount-relative:
 * `/` means `/mcp` and `/mcp/`
 * — exactly what the old exact-path `app.options('/mcp')` route matched — while
 * `/sub` stays a subpath and falls through to the same 404 it gets today, not a
 * phantom preflight. The allow-list carries the SEP-2243 standard headers
 * (`mcp-protocol-version`, `mcp-method`, `mcp-name`): SDK clients send all three
 * on every modern request POST and `createMcpHandler` requires them (400 /
 * -32020), so omitting them here would fail every browser preflight. */
export function corsMiddleware(allowedOriginHostnames: readonly string[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, allowedOriginHostnames)) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After');
      // Key the response by Origin so a CDN/proxy caching one origin's response
      // cannot replay it for a different origin (cache-poison).
      res.header('Vary', 'Origin');
    }
    if (req.method !== 'OPTIONS' || req.path !== '/') {
      next();
      return;
    }
    res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, mcp-protocol-version, mcp-method, mcp-name',
    );
    res.status(204).end();
  };
}

// ─── Rate limiting (public bind only) ────────────────────────────────────────

interface RateBucket {
  windowStart: number;
  count: number;
}

// Fixed 60s window; never tuned, so it is a constant rather than config plumbing.
const RATE_LIMIT_WINDOW_MS = 60_000;

const MAX_RATE_LIMIT_BUCKETS = 10_000;

export interface RateLimiterMiddleware extends RequestHandler {
  close: () => void;
}

/**
 * Fixed-window per-client-IP rate limiter.
 */
export function createRateLimiter(
  max: number,
  maxBuckets = MAX_RATE_LIMIT_BUCKETS,
): RateLimiterMiddleware {
  const buckets = new Map<string, RateBucket>();
  const sweep = setInterval(() => {
    const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS * 2;
    for (const [ip, bucket] of buckets) {
      if (bucket.windowStart < cutoff) buckets.delete(ip);
    }
  }, RATE_LIMIT_WINDOW_MS);
  sweep.unref();

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
      if (bucket) {
        buckets.delete(ip);
      } else if (buckets.size >= maxBuckets) {
        // Buckets stay in ascending windowStart order; stop at the first active window.
        for (const [trackedIp, trackedBucket] of buckets) {
          if (now - trackedBucket.windowStart < RATE_LIMIT_WINDOW_MS) break;
          buckets.delete(trackedIp);
        }
        if (buckets.size >= maxBuckets) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      bucket = { windowStart: now, count: 0 };
      buckets.set(ip, bucket);
    }
    bucket.count += 1;
    if (bucket.count <= max) {
      next();
      return;
    }
    const retryAfterSec = Math.max(
      1,
      Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000),
    );
    sendJsonRpcError(res, 429, JSONRPC_SERVER_ERROR, 'Rate limit exceeded', null, {
      'Retry-After': String(retryAfterSec),
    });
  };

  const limiter = middleware as RateLimiterMiddleware;
  limiter.close = () => {
    clearInterval(sweep);
    buckets.clear();
  };
  return limiter;
}

// ─── Request body budget ──────────────────────────────────────────────────────

function parseContentLength(header: string | string[] | undefined): number | undefined {
  if (typeof header !== 'string') return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Bytes reserved for sub-MiB bodies, so ordinary tool calls never wait behind large uploads. */
const SMALL_BODY_BUDGET_BYTES = 32 * MIB;

/**
 * Bounds the request bytes being buffered and parsed at once: each body is held
 * whole, so a few parallel near-limit uploads could otherwise exhaust the heap.
 * Bodies under 1 MiB draw on their own pool, so the total stays bounded while
 * large uploads cannot starve small calls.
 */
export function createBodyBudget(
  budgetBytes: number,
  unknownCost: number,
  smallBudgetBytes = SMALL_BODY_BUDGET_BYTES,
): RequestHandler {
  const large = { inFlight: 0, limit: budgetBytes };
  const small = { inFlight: 0, limit: smallBudgetBytes };

  return (req: Request, res: Response, next: NextFunction): void => {
    const parsedLength = parseContentLength(req.headers['content-length']);
    // express.json inflates gzip/deflate/br, so Content-Length undercounts an
    // encoded body: charge the most it can grow to (the parser's own limit).
    const encoding = req.headers['content-encoding'];
    const encoded = encoding !== undefined && encoding.trim().toLowerCase() !== 'identity';
    const cost = encoded ? unknownCost : (parsedLength ?? unknownCost);
    const pool = cost < MIB ? small : large;

    // A body that could never fit is over the parser's limit too (http.ts sizes the
    // budget at least that big), so the parser answers 413 from the header unread.
    if (cost > pool.limit) {
      next();
      return;
    }

    if (pool.inFlight + cost > pool.limit) {
      sendJsonRpcError(
        res,
        503,
        JSONRPC_SERVER_ERROR,
        'Server busy: too many request bytes in flight. Retry shortly.',
        null,
        {
          'Retry-After': '1',
        },
      );
      return;
    }

    pool.inFlight += cost;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      pool.inFlight -= cost;
    };

    if (res.closed || res.destroyed) {
      release();
    } else {
      res.once('close', release);
    }

    next();
  };
}

// ─── Endpoint app ─────────────────────────────────────────────────────────────

/** What `createEndpointApp` mounts last, once every check has passed and the body is JSON. */
export type McpRoute = (req: Request, res: Response, parsedBody: unknown) => Promise<void>;

/** The endpoint's express app, plus the one piece of state it owns. */
export interface EndpointApp {
  readonly app: Express;
  /** Stops the rate limiter's sweep. Idempotent. */
  close(): void;
}

/** Body-parser rejections and anything else that reaches the end of the chain. */
function errorHandlerMiddleware(
  err: Error & { status?: number },
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err.status === 413) {
    sendJsonRpcError(
      res,
      413,
      ProtocolErrorCode.InvalidRequest,
      `Request body too large: the limit is ${String(getMaxInboundMessageBytes())} bytes (3 × FS_MAX_FILE_SIZE + 1 MiB). Split the write into smaller calls.`,
    );
    return;
  }
  if (err.status === 415) {
    sendJsonRpcError(
      res,
      415,
      JSONRPC_SERVER_ERROR,
      'Unsupported Media Type: Content-Type charset must be UTF-8',
    );
    return;
  }
  if (err.status === 400) {
    sendJsonRpcError(res, 400, ProtocolErrorCode.ParseError, 'Invalid JSON in request body');
    return;
  }
  Logger.error('[HTTP] Unhandled middleware error:', formatUnknownErrorMessage(err));
  sendJsonRpcError(res, 500, ProtocolErrorCode.InternalError, 'Internal Server Error');
}

/**
 * The endpoint's checks, mounted in order: Host, Origin, CORS, rate limit,
 * protected-resource metadata, health, bearer auth, body budget, JSON parse,
 * content type. `mcpRoute` runs only for a request that passed all of them.
 */
export function createEndpointApp(policy: EndpointPolicy, mcpRoute: McpRoute): EndpointApp {
  const { httpHost, apiKey, allowedHosts, allowedOriginHostnames, publicUrl, trustProxy } = policy;

  // Assembled from the SDK's own gates rather than `createMcpExpressApp`,
  // which mounts `express.json()` for the whole app: that would parse every
  // body before the rate limiter and bearer auth below can refuse it. Host
  // and Origin validation still run first and app-wide, mounted by the same
  // rules `createMcpExpressApp` applies to these inputs.
  const app = express();
  // The SDK gates take mutable arrays; the policy stays readonly.
  if (allowedHosts.length > 0) app.use(hostHeaderValidation([...allowedHosts]));
  if (allowedOriginHostnames.length > 0) {
    app.use(originValidation([...allowedOriginHostnames]));
  } else if (isLoopbackHttpHost(httpHost)) {
    // An all-blank FS_ALLOWED_ORIGINS on a loopback bind keeps the localhost
    // default (see isOriginAllowed in http-policy.ts).
    app.use(localhostOriginValidation());
  }

  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy);
  }

  app.use('/mcp', corsMiddleware(allowedOriginHostnames));

  const rateLimiter = createRateLimiter(policy.rateLimitRpm);
  app.use('/mcp', rateLimiter);

  if (apiKey && allowedHosts.length > 0) {
    const metadataHandler = (req: Request, res: Response): void => {
      const resource = protectedResourceUrl(req, true, publicUrl);
      if (!resource) {
        // Unreachable for the unrestricted case (the gate above excludes it),
        // but defend a FS_PUBLIC_URL parse failure with a bodyless
        // 404 — a generic OAuth client cannot parse a JSON-RPC error envelope.
        res.status(404).end();
        return;
      }
      res.header('Access-Control-Allow-Origin', '*');
      res.status(200).json({
        resource: resource.href,
        bearer_methods_supported: ['header'],
        resource_name: 'filesystem-mcp',
      });
    };
    app.get(
      ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
      metadataHandler,
    );
  }

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      uptime: process.uptime(),
    });
  });

  app.use('/mcp', bearerAuthMiddleware(apiKey, allowedHosts.length > 0, publicUrl));

  const bodyBudget = createBodyBudget(
    Math.max(getMaxInboundMessageBytes(), 128 * MIB),
    getMaxInboundMessageBytes(),
  );

  // One bound for both transports, derived from the write tools' own limit
  // (getMaxInboundMessageBytes): a create the schema accepts must not be
  // refused here. Mounted after CORS, the rate limiter and auth, so a refused
  // request is answered without its body being read. The SDK's handler and
  // adapter get the same number below so their internal defaults (4 MiB)
  // cannot disagree with this parser, although both only read a body when no
  // parsedBody is supplied — which this route never does.
  const parseJson = express.json({ limit: `${String(getMaxInboundMessageBytes())}b` });

  app.post('/mcp', bodyBudget, parseJson, (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJsonRpcError(
          res,
          415,
          JSONRPC_SERVER_ERROR,
          'Unsupported Media Type: Content-Type must be application/json',
        );
        return;
      }
      const parsedBody = req.body as unknown;
      if (parsedBody === undefined) {
        // Undefined tells the Node adapter to read the raw stream without our parser's limit.
        sendJsonRpcError(res, 400, ProtocolErrorCode.ParseError, 'Invalid JSON in request body');
        return;
      }
      await mcpRoute(req, res, parsedBody);
    })().catch(next);
  });

  // Answer non-POST here rather than handing it to `modernNodeHandler`. The
  // SDK's own 405 has the same body and, since 2.4.0, an `Allow: POST` header,
  // but it leaves out the OPTIONS this app answers and routes every routine GET
  // probe through the handler's `onerror` — which this server logs at error level.
  app.all('/mcp', (_req: Request, res: Response) => {
    sendJsonRpcError(res, 405, JSONRPC_SERVER_ERROR, 'Method not allowed.', null, {
      Allow: 'POST, OPTIONS',
    });
  });

  app.use(errorHandlerMiddleware);

  return {
    app,
    close: () => {
      rateLimiter.close();
    },
  };
}
