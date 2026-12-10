// HTTP hosting: express app assembly, security middleware wiring, the modern
// per-request server factory, and listen-filter watcher gating on POST /mcp.
import {
  hostHeaderValidation,
  localhostOriginValidation,
  originValidation,
} from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { McpHttpHandler, ServerNotifier } from '@modelcontextprotocol/server';
import {
  createMcpHandler,
  isJsonContentType,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';

import type { Server } from 'node:http';
import { createServer as createHttpServer } from 'node:http';

import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';

import { formatUnknownErrorMessage } from '../core/errors.ts';
import { Logger } from '../core/observability.ts';
import type { PathGuard, ServerOptions } from '../core/path.ts';
import { getMaxInboundMessageBytes, MIB } from '../core/util.ts';
import type { WatcherRegistry } from '../core/watcher-registry.ts';
import { createRuntimeState, createServer } from '../server.ts';
import {
  bearerAuthMiddleware,
  corsMiddleware,
  createBodyBudget,
  createRateLimiter,
  type EndpointPolicy,
  formatHttpHost,
  isLoopbackHttpHost,
  JSONRPC_SERVER_ERROR,
  protectedResourceUrl,
  type RateLimiterMiddleware,
  resolveEndpointPolicy,
  sendJsonRpcError,
} from './http-policy.ts';
import type { RuntimeConfig } from './shared.ts';
import { jsonRpcRequestId, listenFailureMessage, listenSubscriptionUris } from './shared.ts';

// Must exceed the idle timeout of any proxy in front of this server, or the
// proxy reuses connections the server already closed (intermittent 502s).
// 65 s clears the 60 s default of AWS ALB and nginx.
const KEEPALIVE_TIMEOUT_MS = 65_000;
// A slow client's limit on sending headers; idle keep-alive time does not count.
const HEADERS_TIMEOUT_MS = 10_000;
// Time to receive a whole request: a max-size body (3 × FS_MAX_FILE_SIZE + 1 MiB)
// must fit on a slow link. HEADERS_TIMEOUT_MS still guards slowloris.
const REQUEST_RECEIVE_TIMEOUT_MS = 300_000;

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

function setupExpressApp(
  policy: EndpointPolicy,
  modernNodeHandler: (req: Request, res: Response, parsedBody?: unknown) => Promise<void>,
  sharedPathGuard: PathGuard,
  sharedRegistry: WatcherRegistry,
  notifier: ServerNotifier,
): Express {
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
  app.locals['rateLimiter'] = rateLimiter;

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

  const resourceUpdateSink = notifier.resourceUpdated.bind(notifier);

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
      // Only a structurally valid listen gets watchers, mirroring the stdio
      // gate. A malformed one cannot succeed downstream, so attaching handles
      // for it only gives the response-close release something to undo — and
      // everything that is not a listen takes no watchers either way.
      const requestedUris = listenSubscriptionUris(parsedBody);
      if (requestedUris === undefined) {
        await modernNodeHandler(req, res, parsedBody);
        return;
      }

      // The response owns this Watcher group. `close` fires once, so the
      // listener goes on in the same synchronous run as the acquisition, before
      // anything awaits path validation: a client gone by then cancels whatever
      // is still pending instead of leaking it. An over-cap listen is refused
      // here, before the ack.
      const group = sharedRegistry.acquireAll(sharedPathGuard, requestedUris, resourceUpdateSink);
      res.once('close', () => {
        group.dispose();
      });
      const prepared = await group.ready;
      if (!prepared.ok) {
        sendJsonRpcError(
          res,
          400,
          ProtocolErrorCode.InvalidParams,
          listenFailureMessage(prepared),
          jsonRpcRequestId(parsedBody),
        );
        return;
      }

      // A response already closed when the handler began never fires `close`.
      if (res.closed || res.destroyed || res.writableEnded) group.dispose();

      try {
        await modernNodeHandler(req, res, parsedBody);
      } catch (error) {
        group.dispose();
        throw error;
      }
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

  return app;
}

export async function startHttpServer(
  port: number,
  options: ServerOptions,
  config: RuntimeConfig = {},
): Promise<Server> {
  const policy = resolveEndpointPolicy(config);
  const { httpHost, apiKey } = policy;

  // One state for the whole endpoint. The modern leg builds a fresh McpServer
  // per request, so per-request state would discard every accepted access
  // grant the moment the request ended (re-prompting on each subsequent call
  // and leaving the listen-watcher path validating against a stale allowed
  // set), and would drop a result a tool externalized in one POST before the
  // follow-up resources/read. Grant scope is therefore the endpoint, not the
  // connection: with FS_API_KEY set every caller presents the same key (one
  // auth context by construction), and without it the bind is loopback-only.
  // Split into per-auth-context state if this ever serves more than one
  // credential.
  // The store callback fires only from a tool call, which is long after
  // `modernHandler` below is constructed, so reading it from the closure is safe.
  const state = createRuntimeState(options, {
    onResourcesChanged: () => {
      modernHandler.notify.resourcesChanged();
    },
  });
  await state.pathGuard.recomputeAllowedDirectories();

  const maxRequestBodySize = getMaxInboundMessageBytes();

  const modernHandler: McpHttpHandler = createMcpHandler(
    async ({ era }) => {
      const c = await createServer(options, {
        state,
        notifier: modernHandler.notify,
        era,
        transport: 'http',
        cacheScope: apiKey ? 'private' : 'public',
      });
      return c.mcp;
    },
    {
      // The SDK's default: a 2025-era request is answered by a fresh instance
      // from the same factory, no session. What that leg cannot do — answer an
      // input_required confirmation, deliver a subscription — is refused with a
      // named workaround (define.ts, resources.ts). See docs/adr/003.
      legacy: 'stateless',
      maxRequestBodySize,
      onerror: (error: Error) => {
        Logger.error('[HTTP] modern leg error:', formatUnknownErrorMessage(error));
      },
    },
  );
  const modernNodeHandler = toNodeHandler(modernHandler, {
    maxRequestBodySize,
    // The adapter answers 500 when request conversion or handler.fetch
    // itself throws (e.g. a request racing handler.close()); the entry's
    // own onerror above never sees those. Log the adapter-level refusal so
    // the 500 is not silent.
    onerror: (error: Error) => {
      Logger.error('[HTTP] node adapter error:', formatUnknownErrorMessage(error));
    },
  });

  const app = setupExpressApp(
    policy,
    modernNodeHandler,
    state.pathGuard,
    state.watcherRegistry,
    modernHandler.notify,
  );

  const httpServer = createHttpServer(app);
  httpServer.keepAliveTimeout = KEEPALIVE_TIMEOUT_MS;
  httpServer.headersTimeout = HEADERS_TIMEOUT_MS;
  httpServer.requestTimeout = REQUEST_RECEIVE_TIMEOUT_MS;

  const onHttpServerError = (error: Error): void => {
    Logger.error('[HTTP] runtime server error', {
      host: httpHost,
      port,
      error: formatUnknownErrorMessage(error),
    });
  };
  httpServer.on('error', onHttpServerError);

  const teardown = (): Promise<void> => {
    const limiter = app.locals['rateLimiter'] as RateLimiterMiddleware | undefined;
    limiter?.close();
    // Abort in-flight exchanges first, so no tool call runs against disposed stores.
    return modernHandler
      .close()
      .catch((err: unknown) => {
        Logger.error('[HTTP] Error closing handler:', formatUnknownErrorMessage(err));
      })
      .finally(() => {
        state.dispose();
      });
  };
  const originalClose = httpServer.close.bind(httpServer);
  httpServer.close = function (callback?: (error?: Error) => void) {
    httpServer.closeIdleConnections();
    void teardown().then(() => {
      originalClose(callback);
    });
    return httpServer;
  };

  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      void teardown();
      reject(err);
    };
    httpServer.once('error', onError);

    httpServer.listen(port, httpHost, () => {
      httpServer.removeListener('error', onError);
      Logger.info(`[HTTP] Server listening on http://${formatHttpHost(httpHost)}:${port}`);
      resolve(httpServer);
    });
  });
}
