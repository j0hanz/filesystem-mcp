// HTTP hosting: the endpoint's runtime state, the modern per-request server
// factory, the Listen gate on POST /mcp, and the server lifecycle. The express
// app and the order of its checks live in http-policy.ts.
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { createMcpHandler, ProtocolErrorCode } from '@modelcontextprotocol/server';

import type { Server } from 'node:http';
import { createServer as createHttpServer } from 'node:http';

import { formatUnknownErrorMessage } from '../core/errors.ts';
import { Logger } from '../core/observability.ts';
import type { ServerOptions } from '../core/path.ts';
import { getMaxInboundMessageBytes } from '../core/util.ts';
import { createRuntimeState, createServer } from '../server.ts';
import {
  createEndpointApp,
  formatHttpHost,
  type McpRoute,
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

  const resourceUpdateSink = modernHandler.notify.resourceUpdated.bind(modernHandler.notify);
  // The Listen gate (GLOSSARY.md): the last stop on POST /mcp, after every check
  // createEndpointApp runs.
  const mcpRoute: McpRoute = async (req, res, parsedBody) => {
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
    const group = state.watcherRegistry.acquireAll(
      state.pathGuard,
      requestedUris,
      resourceUpdateSink,
    );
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
  };
  const endpoint = createEndpointApp(policy, mcpRoute);
  const { app } = endpoint;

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
    endpoint.close();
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
