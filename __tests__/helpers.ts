import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ElicitRequest, ElicitResult } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  InMemoryServerEventBus,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { MODERN_PROTOCOL_REVISION } from '../src/core/config.ts';
import {
  ErrorCode,
  formatUnknownErrorMessage,
  isFsError,
  isNodeError,
} from '../src/core/errors.ts';
import type { GuardedFileSystem } from '../src/core/fs.ts';
import { PathGuard, resolveAllowedDirectoriesState } from '../src/core/path.ts';
import type { WatcherRegistry } from '../src/core/watcher-registry.ts';
import { createRuntimeState, createServer } from '../src/server.ts';
import type { FilesystemServerContext } from '../src/server.ts';
import { ALL_TOOLS } from '../src/tools/index.ts';
import { startHttpServer } from '../src/transport.ts';
import { serveStdioConnection } from '../src/transport/stdio.ts';

/** Every registered tool's name - the inventory tests assert `tools/list` against. */
export const ALL_REGISTERED_TOOL_NAMES: readonly string[] = ALL_TOOLS.map((t) => t.name);

/** Create an isolated temp directory for a test, as its real path (no 8.3 or symlink alias). */
export async function createTestRoot(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'fsmcp-test-')));
}

/** Remove a test root directory. */
export async function cleanupTestRoot(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Create a symlink, skipping when Windows permissions do not allow it. */
export async function trySymlink(
  target: string,
  linkPath: string,
  skip: () => void,
  type: 'junction' | 'file' | undefined = 'junction',
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error: unknown) {
    if (
      process.platform === 'win32' &&
      isNodeError(error) &&
      (error.code === 'EPERM' || error.code === 'EACCES')
    ) {
      skip();
      return false;
    }
    throw error;
  }
}

/** Poll until `condition` holds or `timeoutMs` elapses; for debounced notifications. */
export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await setTimeout(20);
  }
}

/**
 * Run `trigger` and resolve when `client` receives notifications/resources/updated for `uri`.
 * The handler is registered before `trigger` runs, so an update that lands before it settles
 * still counts. Replaces any handler registered for the method.
 */
export async function waitForResourceUpdate(
  client: Client,
  uri: string,
  trigger: () => Promise<unknown>,
  timeoutMs = 5000,
): Promise<void> {
  const started = Date.now();
  let arrived = false;
  const others: string[] = [];
  client.setNotificationHandler('notifications/resources/updated', (n) => {
    const got = (n.params as { uri: string }).uri;
    if (got === uri) arrived = true;
    else others.push(got);
  });
  await trigger();
  await waitFor(() => arrived, timeoutMs);
  assert.ok(
    arrived,
    `no notifications/resources/updated for ${uri} within ${timeoutMs}ms ` +
      `(waited ${String(Date.now() - started)}ms; other URIs notified: ${others.length ? others.join(', ') : 'none'})`,
  );
}

/**
 * Assert each notification (`performance.now()` stamps, in order) came in its own debounce round.
 * Rounds are always at least the 50 ms watcher debounce apart, and macOS FSEvents can split one
 * write into two of them; a duplicated sink instead fires twice inside one round, under 1 ms
 * apart. The stamps are taken on the client, where a stall can pull two rounds closer, so the
 * floor sits well below the debounce. Only for a server in this process: a server process keeps
 * sending while this one stalls, and its pipe then hands two rounds over at once.
 */
export function assertOneNotificationPerRound(arrivalsMs: readonly number[], what: string): void {
  assert.ok(arrivalsMs.length > 0, `${what}: no notification arrived`);
  const gaps = arrivalsMs.slice(1).map((at, i) => at - (arrivalsMs[i] ?? at));
  assert.ok(
    gaps.every((gap) => gap >= 10),
    `${what}: notifications ${gaps.map((gap) => gap.toFixed(1)).join(', ')} ms apart, two in one debounce round`,
  );
}

/** An assert.rejects matcher: FsError with `code`; `message` is included (string) or matched (RegExp). */
export function fsErrorMatcher(
  code: ErrorCode,
  message?: string | RegExp,
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert(isFsError(error), `expected FsError, got ${formatUnknownErrorMessage(error)}`);
    assert.strictEqual(error.code, code);
    if (typeof message === 'string') {
      assert.ok(error.message.includes(message), `expected message to include: ${message}`);
    } else if (message instanceof RegExp) {
      assert.match(error.message, message);
    }
    return true;
  };
}

/**
 * Run `fn` with the named env vars pinned, restoring every prior value after.
 * `undefined` in `vars` unsets the var; a prior value that was unset restores
 * by deleting, an empty-string prior restores as set. Restores in a finally
 * when the awaited call returns, never via t.after: node:test runs after hooks
 * FIFO, so hook-based restore re-applies a later block's pins over an earlier
 * block's restore (the two-block suite in security.test.ts pins this).
 */
/** One-shot copy through the guard: plan, then execute. */
export async function copyVia(
  fs: GuardedFileSystem,
  source: string,
  destination: string,
): Promise<void> {
  const plan = await fs.planTransfer('copy', { source, destination });
  await fs.executeTransfer(plan);
}

export async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
}

/** Run `fn` with FS_ROOT_BOUNDARY set to `boundary`, restoring the prior value after. */
export function withBoundary<T>(boundary: string, fn: () => Promise<T>): Promise<T> {
  return withEnv({ FS_ROOT_BOUNDARY: boundary }, fn);
}

/** A PathGuard initialized straight from `dirs` — no CLI/env recompute. */
export async function makeGuard(dirs: readonly string[]): Promise<PathGuard> {
  const guard = new PathGuard();
  guard.initialize(await resolveAllowedDirectoriesState(dirs));
  return guard;
}

/** Create an MCP server context pointed at the given allowed dirs. */
export async function createTestServer(
  allowedDirs: string[],
  options: { readOnly?: boolean; readOnlyDirs?: string[] } = {},
): Promise<FilesystemServerContext> {
  return createServer({ cliAllowedDirs: allowedDirs, ...options });
}

export interface TestClientContext {
  client: Client;
  serverCtx: FilesystemServerContext;
  close: () => Promise<void>;
}

/** Create an in-memory client-server linked pair (zero-mocking direct pairing). */
export async function createTestClientPair(
  allowedDirs: string[],
  options: { readOnly?: boolean; readOnlyDirs?: string[] } = {},
): Promise<TestClientContext> {
  const serverCtx = await createTestServer(allowedDirs, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const client = new Client({ name: 'test-harness', version: '1.0.0' }, { capabilities: {} });

  await Promise.all([client.connect(clientTransport), serverCtx.mcp.connect(serverTransport)]);

  return {
    client,
    serverCtx,
    close: async () => {
      await client.close();
      await serverCtx.mcp.close();
    },
  };
}

/**
 * Elicitation handler: returns the `ElicitResult` the client auto-fulfils an
 * `input_required` round-trip with. The SDK retries the original `tools/call`
 * carrying the returned `content` as `inputResponses`.
 */
export type ElicitHandler = (request: ElicitRequest) => Promise<ElicitResult> | ElicitResult;

/**
 * A client/server pair pinned to the 2026-07-28 era, with form-mode
 * elicitation declared and `elicitHandler` registered for `elicitation/create`
 * so an `input_required` round-trip is auto-fulfilled on the modern in-band
 * wire (retry with `inputResponses` + byte-exact `requestState` echo).
 *
 * There is no in-memory serving entry — `InMemoryTransport.createLinkedPair()`
 * connects 2025-era instances only, which silently routed these flows through
 * the legacy shim — so this drives `createMcpHandler` through its fetch
 * function; the URL is never dialed. `legacy: 'reject'` plus the era assertion
 * below make a silent legacy fallback impossible. One runtime state is shared
 * across the per-request instances, like the production HTTP leg, so an
 * accepted access grant survives the request that accepted it.
 */
export async function createElicitationClientPair(
  allowedDirs: string[],
  elicitHandler: ElicitHandler,
  /**
   * `noElicitation` connects a client that declares no elicitation capability
   * and registers no handler — the shape every host without a confirmation UI
   * presents. Handlers that would ask for one must detect it and answer with a
   * tool error naming the way around it.
   */
  options: { noElicitation?: boolean } = {},
) {
  const state = createRuntimeState({ cliAllowedDirs: allowedDirs });
  await state.pathGuard.recomputeAllowedDirectories();

  const handler = createMcpHandler(
    async () => {
      const serverCtx = await createServer({ cliAllowedDirs: allowedDirs }, { state });
      return serverCtx.mcp;
    },
    { legacy: 'reject' },
  );

  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });

  const client = new Client(
    { name: 'test-elicit', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'auto' },
      capabilities: options.noElicitation ? {} : { elicitation: { form: {} } },
    },
  );
  if (!options.noElicitation) {
    client.setRequestHandler('elicitation/create', elicitHandler);
  }

  await client.connect(transport);
  assert.strictEqual(
    client.getProtocolEra(),
    'modern',
    'elicitation pair must negotiate the 2026-07-28 era — a legacy fallback would test the shim instead of the modern in-band input_required wire',
  );

  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
      state.dispose();
    },
  };
}

export interface TestHttpContext {
  client: Client;
  handler: ReturnType<typeof createMcpHandler>;
  registry: WatcherRegistry;
  close: () => Promise<void>;
}

/** Create an in-process HTTP client/handler harness via createMcpHandler's handler.fetch. */
export async function createTestHttpHarness(
  allowedDirs: string[],
  options: { legacy?: 'stateless' | 'reject' } = {},
): Promise<TestHttpContext> {
  const bus = new InMemoryServerEventBus();
  const notifier = {
    toolsChanged: () => {},
    promptsChanged: () => {},
    resourcesChanged: () => {},
    resourceUpdated: (uri: string) => {
      bus.publish({ kind: 'resource_updated', uri });
    },
  };
  // One state for the whole harness, mirroring http.ts: createMcpHandler
  // builds a fresh McpServer per request in both eras, so a per-request store
  // would discard an externalized result before a follow-up resources/read (or
  // a legacy request, which never shares an instance at all) could see it.
  const state = createRuntimeState(
    { cliAllowedDirs: allowedDirs },
    {
      onResourcesChanged: () => {
        notifier.resourcesChanged();
      },
    },
  );
  await state.pathGuard.recomputeAllowedDirectories();
  const handler = createMcpHandler(
    async ({ era }) => {
      const serverCtx = await createServer(
        { cliAllowedDirs: allowedDirs },
        {
          state,
          notifier,
          era,
          // As http.ts passes it: a guard that started refusing on HTTP fails here.
          transport: 'http',
        },
      );
      return serverCtx.mcp;
    },
    { bus, legacy: options.legacy ?? 'stateless' },
  );

  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });

  const client = new Client(
    { name: 'http-test-harness', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );

  await client.connect(transport);

  return {
    client,
    handler,
    registry: state.watcherRegistry,
    close: async () => {
      await client.close();
      await handler.close();
      state.dispose();
    },
  };
}

export const TEST_API_KEY = 'example-test-key-0123456789';

export interface HttpTestContext {
  port: number;
  /** The `/mcp` endpoint of the booted server. */
  base: URL;
  /** Connect a bearer-authenticated client; `onElicit` opts it into form elicitation. */
  makeClient: (name: string, onElicit?: ElicitHandler) => Promise<Client>;
  close: () => Promise<void>;
}

/**
 * Boot a real HTTP server on an ephemeral port for one test file, with the env
 * it needs and every client it opens tracked for teardown.
 *
 * `extraEnv` adds to (or overrides) `HTTP_TEST_ENV` — e.g. `FS_ROOT_BOUNDARY` so
 * an access grant sticks, or a rate-limit cap. Every key touched is saved
 * before it is set and restored on `close`, so a var the process already
 * carried survives the test.
 */
export async function bootHttpTest(
  allowedDirs: string[],
  extraEnv: Record<string, string> = {},
): Promise<HttpTestContext> {
  const env = { ...extraEnv };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }

  const httpServer = await startHttpServer(
    0,
    { cliAllowedDirs: allowedDirs },
    { apiKey: TEST_API_KEY },
  );
  const port = (httpServer.address() as AddressInfo).port;
  const base = new URL(`http://127.0.0.1:${port}/mcp`);
  const clients: Client[] = [];

  return {
    port,
    base,
    async makeClient(name, onElicit) {
      const transport = new StreamableHTTPClientTransport(base, {
        fetch: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${TEST_API_KEY}`);
          return fetch(url, { ...init, headers });
        },
      });
      const client = new Client(
        { name, version: '1.0.0' },
        {
          versionNegotiation: { mode: 'auto' },
          ...(onElicit ? { capabilities: { elicitation: { form: {} } } } : {}),
        },
      );
      if (onElicit) client.setRequestHandler('elicitation/create', onElicit);
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    close: async () => {
      // A test that closed its own client already is the normal case, not an
      // error — close is idempotent enough to swallow the second attempt.
      for (const client of clients) {
        await client.close().catch(() => {});
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      for (const [key, value] of saved) {
        // Reflect over `delete`: an empty string is not the same as unset here
        // (API_KEY='' would read as "auth configured"), so the key must go.
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    },
  };
}

/**
 * Spawn the real stdio server — `src/index.ts` (Node strips the types) or, with
 * `entry: 'dist'`, the built `dist/index.js` that `npx` runs — and connect a client.
 * Use it for what only a real process has: the stdin/stdout pipes, CLI flags,
 * process exit. `createMemoryStdioServer` covers the Listen gate in-process.
 * It mirrors `node src/index.ts <flags> <allowedDir>`.
 * `cliFlags` land before the positional root, which is where argv-only
 * behaviour (`--read-only`, `--root-boundary`) gets its end-to-end coverage.
 */
export async function createStdioClient(
  allowedDir: string,
  extraEnv: Record<string, string> = {},
  cliFlags: readonly string[] = [],
  entry: 'src' | 'dist' = 'src',
) {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const entryPath =
    entry === 'dist' ? join(repoRoot, 'dist', 'index.js') : join(repoRoot, 'src', 'index.ts');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath, ...cliFlags, allowedDir],
    cwd: repoRoot,
    env: { ...getDefaultEnvironment(), ...extraEnv },
  });
  const client = new Client(
    { name: 'stdio-test-harness', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

/** Spawn the stdio entry without an SDK client so malformed wire messages can be tested. */
export async function createRawStdioServer(
  allowedDir: string,
  extraEnv: Record<string, string> = {},
) {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const child = spawn(process.execPath, [join(repoRoot, 'src', 'index.ts'), allowedDir], {
    cwd: repoRoot,
    env: { ...getDefaultEnvironment(), ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const queued: JSONRPCMessage[] = [];
  const waiters: ((message: JSONRPCMessage) => void)[] = [];

  lines.on('line', (line) => {
    const message = JSON.parse(line) as JSONRPCMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queued.push(message);
  });

  return {
    child,
    send: async (message: JSONRPCMessage) => {
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    sendMany: async (messages: readonly JSONRPCMessage[]) => {
      await new Promise<void>((resolve, reject) => {
        const payload = messages.map((message) => JSON.stringify(message)).join('\n');
        child.stdin.write(`${payload}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    nextMessage: async () => {
      const message = queued.shift();
      if (message) return message;
      return new Promise<JSONRPCMessage>((resolve) => {
        waiters.push(resolve);
      });
    },
    close: async () => {
      lines.close();
      child.stdin.end();
      await closed;
    },
  };
}

/**
 * The stdio connection served in-process over an in-memory transport: the same
 * Listen gate and wire rules as `createRawStdioServer`, without a child process.
 */
export async function createMemoryStdioServer(allowedDir: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdioConnection({ cliAllowedDirs: [allowedDir] }, serverSide);
  const queued: JSONRPCMessage[] = [];
  const waiters: ((message: JSONRPCMessage) => void)[] = [];
  clientSide.onmessage = (message) => {
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queued.push(message);
  };
  await clientSide.start();

  return {
    send: (message: JSONRPCMessage) => clientSide.send(message),
    // Every send starts before any is awaited, so they land in one turn, as one
    // stdin chunk would.
    sendMany: async (messages: readonly JSONRPCMessage[]) => {
      await Promise.all(messages.map((message) => clientSide.send(message)));
    },
    nextMessage: async () => {
      const message = queued.shift();
      if (message) return message;
      return new Promise<JSONRPCMessage>((resolve) => {
        waiters.push(resolve);
      });
    },
    close: async () => {
      await handle.close();
      await clientSide.close();
    },
  };
}

/** An SDK client on the in-process stdio connection; see `createMemoryStdioServer`. */
export async function createMemoryStdioClient(allowedDir: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdioConnection({ cliAllowedDirs: [allowedDir] }, serverSide);
  const client = new Client(
    { name: 'stdio-test-harness', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

/** Write a text file into the test root. */
export async function writeTestFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const fullPath = join(root, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, 'utf-8');
  return fullPath;
}

/** Generate a file with N lines. */
export async function writeNLineFile(
  root: string,
  name: string,
  lineCount: number,
): Promise<string> {
  const lines = Array.from({ length: lineCount }, (_, i) => `Line ${i + 1}`);
  return writeTestFile(root, name, lines.join('\n') + '\n');
}

/**
 * The `_meta` stamp a raw 2026-era request carries. The revision is derived
 * from `MODERN_PROTOCOL_REVISION`, so an era migration edits one constant.
 */
export function modernClientMeta(name: string, clientCapabilities: Record<string, unknown> = {}) {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_REVISION,
    [CLIENT_CAPABILITIES_META_KEY]: clientCapabilities,
    [CLIENT_INFO_META_KEY]: { name, version: '1.0.0' },
  };
}

/** First text content block of a tool result (assert its shape at one owner). */
export function firstTextBlock(result: { content: readonly unknown[] }): {
  type: string;
  text?: string;
} {
  return result.content[0] as { type: string; text?: string };
}

/** Structured per-path failure summary from a read/search tool result. */
export function failedSummary(result: { _meta?: unknown }):
  | {
      results?: { error?: { code?: string; message?: string; suggestion?: string } }[];
      summary?: { failed?: number };
    }
  | undefined {
  return result._meta as
    | {
        results?: { error?: { code?: string; message?: string; suggestion?: string } }[];
        summary?: { failed?: number };
      }
    | undefined;
}
