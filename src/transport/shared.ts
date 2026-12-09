// Pieces both transport legs share: the runtime config contract, the JSON-RPC
// error envelope, and the words for a `subscriptions/listen` refusal. stdio
// and HTTP gate the same message shape; only what ends a listen's Watcher
// group differs (request cancellation or completion vs response close).
import { JSONRPC_VERSION, specTypeSchemas } from '@modelcontextprotocol/server';

import { formatUnknownErrorMessage } from '../core/errors.ts';
import {
  MAX_WATCHERS,
  type WatcherAttachResult,
  type WatcherGroupResult,
} from '../core/watcher-registry.ts';

/**
 * Runtime inputs the CLI resolves once (flag, else the operator's env var) and
 * hands the transport. Separate from `ServerOptions` because that object is
 * `PathGuard`'s constructor argument: the filesystem guard has no use for a
 * bind address and no business holding a bearer secret.
 */
export interface RuntimeConfig {
  /** `--http-host` or `FS_HTTP_HOST`. The HTTP bind defaults to loopback without it. */
  httpHost?: string | undefined;
  /** `--api-key` or `FS_API_KEY`. Unset means open access (loopback dev mode). */
  apiKey?: string | undefined;
}

/** The request id of a parsed JSON-RPC body, for error-envelope echo. */
export function jsonRpcRequestId(parsedBody: unknown): string | number | null {
  const id = (parsedBody as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/**
 * The one JSON-RPC error envelope both legs refuse in. HTTP wraps it in
 * `sendJsonRpcError` to add status and headers; stdio hands it straight to the
 * wire. A second hand-built literal is how the two drift apart. An `undefined`
 * id is omitted, not sent as `null`: stdio refuses an oversized ID without
 * echoing one.
 */
export function jsonRpcError<Id extends string | number | null>(
  code: number,
  message: string,
  id: Id | undefined,
): { jsonrpc: typeof JSONRPC_VERSION; id?: Id; error: { code: number; message: string } } {
  return {
    jsonrpc: JSONRPC_VERSION,
    ...(id === undefined ? {} : { id }),
    error: { code, message },
  };
}

/**
 * The de-duplicated `resourceSubscriptions` URIs of a structurally valid
 * `subscriptions/listen` request — `[]` when it names none — or `undefined` for
 * anything else, including a listen the schema rejects. Both legs gate watcher
 * attachment on this: a malformed listen cannot succeed downstream, so creating
 * and tearing down `fs.watch` handles for it is pure waste — and on HTTP the
 * teardown depended on the response-close listener firing.
 *
 * The method check runs first because every inbound stdio message passes
 * through here; only a listen pays for the schema parse.
 */
export function listenSubscriptionUris(message: unknown): string[] | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  if ((message as { method?: unknown }).method !== 'subscriptions/listen') return undefined;
  const result = specTypeSchemas.SubscriptionsListenRequest['~standard'].validate(message);
  if (result instanceof Promise || result.issues !== undefined) return undefined;
  // De-duplicate: one URI named twice needs one lease, not two.
  return [...new Set(result.value.params.notifications.resourceSubscriptions ?? [])];
}

const WATCHER_FAILURE_REASONS = {
  'bad-uri': 'unsupported resource URI',
  capped: `watcher limit ${MAX_WATCHERS} reached`,
  'attach-failed': 'filesystem watcher could not be created',
  cancelled: 'subscription was cancelled during setup',
} as const;

function watcherFailureMessage(
  uri: string,
  result: Exclude<WatcherAttachResult, { ok: true }>,
): string {
  const why =
    result.reason === 'invalid-path'
      ? formatUnknownErrorMessage(result.error)
      : WATCHER_FAILURE_REASONS[result.reason];
  return `Cannot subscribe to ${uri}: ${why}`;
}

/** What a refused `subscriptions/listen` tells the client, before the ack. */
export function listenFailureMessage(result: Exclude<WatcherGroupResult, { ok: true }>): string {
  return result.reason === 'over-cap'
    ? `subscriptions/listen asks for ${String(result.requested)} new URIs, but only ${String(result.available)} watcher slots remain (cap ${String(MAX_WATCHERS)}). Shorten the resourceSubscriptions list.`
    : watcherFailureMessage(result.uri, result.failure);
}
