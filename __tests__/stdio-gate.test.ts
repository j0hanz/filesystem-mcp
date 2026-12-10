// sort-imports-ignore
// The cap must be set before watcher-registry.ts loads, so this side-effect
// import stays first; the import sorter would move it below './helpers.ts'.
import './watcher-cap-one.ts';

import type { McpSubscription } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';

import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { buildFileResourceUri } from '../src/core/file-uri.ts';
import { MAX_STDIO_REQUEST_ID_BYTES } from '../src/core/outbound.ts';
import { MIB } from '../src/core/util.ts';
import { MAX_WATCHERS } from '../src/core/watcher-registry.ts';
import {
  ALL_REGISTERED_TOOL_NAMES,
  cleanupTestRoot,
  createMemoryStdioClient,
  createMemoryStdioServer,
  createTestRoot,
  modernClientMeta,
  waitFor,
  waitForResourceUpdate,
  writeTestFile,
} from './helpers.ts';

const MODERN_META = modernClientMeta('memory-stdio-test');

type MemoryHarness = Awaited<ReturnType<typeof createMemoryStdioServer>>;

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([
    p,
    setTimeout(ms).then(() => {
      throw new Error(`operation did not settle within ${ms}ms`);
    }),
  ]);

async function discoverModern(harness: MemoryHarness) {
  await harness.send({
    jsonrpc: '2.0',
    id: 'discover',
    method: 'server/discover',
    params: { _meta: MODERN_META },
  });
  const response = await harness.nextMessage();
  assert.ok('result' in response, JSON.stringify(response));
  return response;
}

/** Skip messages until one carries `id`; the SDK may answer or close a listen in between. */
async function nextWithId(harness: MemoryHarness, id: string | number): Promise<JSONRPCMessage> {
  for (;;) {
    const message = await harness.nextMessage();
    if ('id' in message && message.id === id) return message;
  }
}

function listenRequest(id: string, uris: readonly string[]): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    method: 'subscriptions/listen',
    params: { _meta: MODERN_META, notifications: { resourceSubscriptions: [...uris] } },
  };
}

async function nextAcknowledged(harness: MemoryHarness): Promise<void> {
  for (;;) {
    const message = await harness.nextMessage();
    assert.ok(!('error' in message), JSON.stringify(message));
    if ('method' in message && message.method === 'notifications/subscriptions/acknowledged') {
      return;
    }
  }
}

describe('stdio Listen gate (in-memory transport)', () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await createTestRoot();
  });

  after(async () => {
    if (tmpDir) await cleanupTestRoot(tmpDir);
  });

  it('runs at a watcher cap of 1', () => {
    // watcher-cap-one.ts must load before anything that loads watcher-registry.ts.
    assert.equal(MAX_WATCHERS, 1);
  });

  it('serves a modern discover over an in-memory transport', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      await discoverModern(harness);
    } finally {
      await harness.close();
    }
  });

  it('closing the connection twice does not throw', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    await harness.close();
    await assert.doesNotReject(harness.close());
  });

  it('refuses a request reusing an open listen ID and keeps the listen live', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const file = await writeTestFile(tmpDir, 'dup-id.txt', 'before');
      const uri = buildFileResourceUri(file);
      await harness.send(listenRequest('L1', [uri]));
      await within(nextAcknowledged(harness), 2000);

      await harness.send({
        jsonrpc: '2.0',
        id: 'L1',
        method: 'tools/list',
        params: { _meta: MODERN_META },
      });
      const refused = await within(harness.nextMessage(), 2000);
      assert.ok('error' in refused, JSON.stringify(refused));
      assert.equal(refused.id, 'L1');
      assert.equal(refused.error.code, ProtocolErrorCode.InvalidRequest);
      assert.match(
        refused.error.message,
        /Request ID "L1" is in use by an open subscriptions\/listen/,
      );

      await writeFile(file, 'after');
      const updated = await within(harness.nextMessage(), 750);
      assert.ok('method' in updated, JSON.stringify(updated));
      assert.equal(updated.method, 'notifications/resources/updated');
      assert.equal(updated.params?.['uri'], uri);
    } finally {
      await harness.close();
    }
  });

  it('a cancelled listen frees its ID for a later request', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const uri = buildFileResourceUri(await writeTestFile(tmpDir, 'freed-id.txt', 'x'));
      await harness.send(listenRequest('L2', [uri]));
      await within(nextAcknowledged(harness), 2000);
      await harness.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'L2' },
      });
      await harness.send({
        jsonrpc: '2.0',
        id: 'L2',
        method: 'tools/list',
        params: { _meta: MODERN_META },
      });
      await within(
        (async () => {
          for (;;) {
            const reply = await nextWithId(harness, 'L2');
            if ('error' in reply) assert.doesNotMatch(reply.error.message, /in use/);
            if ('result' in reply && Array.isArray(reply.result['tools'])) return;
          }
        })(),
        2000,
      );
    } finally {
      await harness.close();
    }
  });

  it('a cancel for a request the gate does not track reaches the SDK', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const file = await writeTestFile(tmpDir, 'cancel-target.txt', 'x');
      const read = (id: string): JSONRPCMessage => ({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: file }, _meta: MODERN_META },
      });
      // Not a listen, so the gate holds no state for it. Delivered, the cancel
      // makes the SDK drop the answer; swallowed, `slow` would still be answered.
      await harness.sendMany([
        read('slow'),
        { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow' } },
        read('after'),
      ]);
      await within(
        (async () => {
          for (;;) {
            const message = await harness.nextMessage();
            if (!('id' in message)) continue;
            assert.notEqual(message.id, 'slow', 'the cancelled request was answered');
            if (message.id === 'after') return;
          }
        })(),
        2000,
      );
    } finally {
      await harness.close();
    }
  });

  it('a listen naming no resources takes no watcher', async () => {
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const uri = buildFileResourceUri(await writeTestFile(tmpDir, 'after-empty.txt', 'x'));
      await harness.send(listenRequest('empty', []));
      await harness.send(listenRequest('one', [uri]));
      // Two acknowledgements, and no InvalidParams refusal for `one` at cap 1.
      await within(nextAcknowledged(harness), 2000);
      await within(nextAcknowledged(harness), 2000);
    } finally {
      await harness.close();
    }
  });

  it('a Client with auto negotiation lists every registered tool', async () => {
    const { client, close } = await createMemoryStdioClient(tmpDir);
    try {
      const { tools } = await client.listTools();
      assert.deepStrictEqual(
        tools.map((t) => t.name).sort(),
        [...ALL_REGISTERED_TOOL_NAMES].sort(),
      );
    } finally {
      await close();
    }
  });
});

describe('stdio Listen gate over an SDK client (in-memory transport)', () => {
  let tmpDir: string;
  let harness: Awaited<ReturnType<typeof createMemoryStdioClient>>;
  const subscriptions: McpSubscription[] = [];

  before(async () => {
    tmpDir = await createTestRoot();
    harness = await createMemoryStdioClient(tmpDir);
  });

  // At cap 1 a listen left open would starve the next case's listen.
  afterEach(async () => {
    for (const s of subscriptions.splice(0)) await s.close().catch(() => {});
  });

  after(async () => {
    if (harness) await harness.close();
    if (tmpDir) await cleanupTestRoot(tmpDir);
  });

  it('STDIO-003: subscriptions/listen delivers resource updates over stdio', async () => {
    // The SDK acknowledges the listen and routes outbound change notifications,
    // but attaches no watcher — the entry taps the wire for the inbound filter
    // so one gets attached. Without that tap this never fires.
    const filePath = await writeTestFile(tmpDir, 'listen.txt', 'initial');
    const uri = buildFileResourceUri(filePath);

    subscriptions.push(await harness.client.listen({ resourceSubscriptions: [uri] }));

    await waitForResourceUpdate(harness.client, uri, () => writeFile(filePath, 'changed'));
  });

  it('STDIO-004: re-listening on one URI registers one watcher callback, not one per listen', async () => {
    // Two open listen streams both match this URI, so the SDK router delivers
    // two notifications per change — that fan-out is expected. What must NOT
    // scale is the registry side: the notify sink is one closure per
    // connection, so the second listen's lease carries the same callback and
    // the registry de-duplicates it by identity in each notification round. A
    // sink built per listen would add a second callback, each sending its own
    // update through the same two streams — 4 notifications.
    const filePath = await writeTestFile(tmpDir, 'relisten.txt', 'initial');
    const uri = buildFileResourceUri(filePath);
    const streams = 2;
    // Updates per listen stream, keyed by the SDK's subscription id.
    const counts = new Map<unknown, number>();

    harness.client.setNotificationHandler('notifications/resources/updated', (n) => {
      const params = n.params as { uri: string; _meta?: Record<string, unknown> };
      if (params.uri !== uri) return;
      const stream = params._meta?.['io.modelcontextprotocol/subscriptionId'];
      counts.set(stream, (counts.get(stream) ?? 0) + 1);
    });

    for (let i = 0; i < streams; i += 1) {
      subscriptions.push(await harness.client.listen({ resourceSubscriptions: [uri] }));
    }

    await writeFile(filePath, 'changed');
    await waitFor(() => counts.size >= streams, 5000);
    // Settle past the registry's 50ms debounce so a stacked second callback
    // would have landed by now.
    await setTimeout(200);

    assert.strictEqual(counts.size, streams, 'one update stream per listen');
    // macOS FSEvents can split one write into two rounds, and a stall in this
    // process lets the server's pipe hand both over at once, so no count or
    // gap tells a split from a stacked callback there. The sink is the same
    // code on every OS; the other legs pin it.
    if (process.platform === 'darwin') return;
    for (const [stream, count] of counts) {
      assert.strictEqual(
        count,
        1,
        `listen stream ${String(stream)}: two updates for one write means a stacked notify callback`,
      );
    }
  });

  it('STDIO-005: rejects a missing filesystem resource before acknowledging the listen', async () => {
    const uri = buildFileResourceUri(join(tmpDir, 'missing-listen.txt'));

    await assert.rejects(
      harness.client.listen({ resourceSubscriptions: [uri] }),
      (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, ProtocolErrorCode.InvalidParams);
        return true;
      },
    );
  });
});

describe('Stdio request ID envelope bounds', () => {
  afterEach(() => {
    delete process.env['FS_ROOT_BOUNDARY'];
  });

  it('rejects oversized IDs without echoing them or dispatching work, and stays usable', async () => {
    const root = await createTestRoot();
    process.env['FS_ROOT_BOUNDARY'] = root;
    const harness = await createMemoryStdioServer(root);
    try {
      const target = join(root, 'must-not-exist.txt');
      for (const request of [
        {
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        },
        {
          method: 'tools/call',
          params: {
            name: 'create',
            arguments: { files: [{ path: target, content: 'not authorized' }] },
          },
        },
        { method: 'resources/read', params: { uri: buildFileResourceUri(target) } },
        {
          method: 'subscriptions/listen',
          params: { notifications: { resourceSubscriptions: [buildFileResourceUri(target)] } },
        },
      ]) {
        for (const id of [
          'x'.repeat(MAX_STDIO_REQUEST_ID_BYTES - 1),
          '"'.repeat(MAX_STDIO_REQUEST_ID_BYTES / 2),
          'é'.repeat(MAX_STDIO_REQUEST_ID_BYTES / 2),
          'x'.repeat(11 * MIB),
        ]) {
          await harness.send({
            jsonrpc: '2.0',
            id,
            ...request,
            params: { ...request.params, _meta: MODERN_META },
          });
          const response = await within(harness.nextMessage(), 5000);
          assert.ok('error' in response);
          assert.equal(response.id, undefined);
          assert.equal(response.error.code, ProtocolErrorCode.InvalidRequest);
          assert.match(response.error.message, /request ID.*1024.*shorter ID/);
          assert.ok(Buffer.byteLength(JSON.stringify(response)) < 1024);
        }
      }
      await assert.rejects(stat(target), { code: 'ENOENT' });
      await discoverModern(harness);
    } finally {
      await harness.close();
      await cleanupTestRoot(root);
    }
  });

  it('rejects oversized progress tokens under their request ID before dispatching work', async () => {
    const root = await createTestRoot();
    process.env['FS_ROOT_BOUNDARY'] = root;
    const harness = await createMemoryStdioServer(root);
    try {
      await discoverModern(harness);
      const target = join(root, 'token-target.txt');
      const createCall = (id: string, progressToken: string, content: string) =>
        harness.send({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'create',
            arguments: { files: [{ path: target, content }] },
            _meta: { ...MODERN_META, progressToken },
          },
        });
      for (const progressToken of [
        'x'.repeat(MAX_STDIO_REQUEST_ID_BYTES - 1),
        '"'.repeat(MAX_STDIO_REQUEST_ID_BYTES / 2),
        'é'.repeat(MAX_STDIO_REQUEST_ID_BYTES / 2),
        'x'.repeat(11 * MIB),
      ]) {
        await createCall('token', progressToken, 'not authorized');
        // The refusal is the first frame: no progress notification went out.
        const response = await within(harness.nextMessage(), 5000);
        assert.ok('error' in response, JSON.stringify(response).slice(0, 200));
        assert.equal(response.id, 'token');
        assert.equal(response.error.code, ProtocolErrorCode.InvalidRequest);
        assert.match(response.error.message, /progress token.*1024.*shorter token/);
        assert.ok(Buffer.byteLength(JSON.stringify(response)) < 1024);
      }
      await assert.rejects(stat(target), { code: 'ENOENT' });

      // A token exactly at the bound runs, and every progress frame echoes it.
      const progressToken = 'x'.repeat(MAX_STDIO_REQUEST_ID_BYTES - 2);
      await createCall('bounded', progressToken, 'authorized');
      let frames = 0;
      let response = await within(harness.nextMessage(), 5000);
      while ('method' in response) {
        assert.equal(response.method, 'notifications/progress');
        assert.equal(response.params?.['progressToken'], progressToken);
        frames++;
        response = await within(harness.nextMessage(), 5000);
      }
      assert.ok('result' in response, JSON.stringify(response).slice(0, 200));
      assert.equal(response.id, 'bounded');
      assert.ok(frames > 0, 'progress frames carry the bounded token');
      assert.equal(await readFile(target, 'utf8'), 'authorized');
    } finally {
      await harness.close();
      await cleanupTestRoot(root);
    }
  });

  it('echoes numeric and boundary-sized encoded IDs with near-limit tool and resource results', async () => {
    const root = await createTestRoot();
    process.env['FS_ROOT_BOUNDARY'] = root;
    const harness = await createMemoryStdioServer(root);
    try {
      const file = await writeTestFile(root, 'near-limit.txt', 'x'.repeat(9.5 * MIB));
      await discoverModern(harness);
      for (const id of [
        0,
        'x'.repeat(MAX_STDIO_REQUEST_ID_BYTES - 2),
        '"'.repeat((MAX_STDIO_REQUEST_ID_BYTES - 2) / 2),
        'é'.repeat((MAX_STDIO_REQUEST_ID_BYTES - 2) / 2),
      ]) {
        for (const request of [
          { method: 'tools/call', params: { name: 'read', arguments: { path: file } } },
          { method: 'resources/read', params: { uri: buildFileResourceUri(file) } },
        ]) {
          await harness.send({
            jsonrpc: '2.0',
            id,
            ...request,
            params: { ...request.params, _meta: MODERN_META },
          });
          const response = await within(harness.nextMessage(), 5000);
          assert.ok('result' in response);
          assert.equal(response.id, id);
          const bytes = Buffer.byteLength(JSON.stringify(response));
          assert.ok(bytes > 9.5 * MIB && bytes < 10 * MIB, `wire response: ${String(bytes)} bytes`);
        }
      }
      await writeFile(file, '"'.repeat(6 * MIB));
      const id = 'x'.repeat(MAX_STDIO_REQUEST_ID_BYTES - 2);
      for (const request of [
        { method: 'tools/call', params: { name: 'read', arguments: { path: file } } },
        { method: 'resources/read', params: { uri: buildFileResourceUri(file) } },
      ]) {
        await harness.send({
          jsonrpc: '2.0',
          id,
          ...request,
          params: { ...request.params, _meta: MODERN_META },
        });
        const response = await within(harness.nextMessage(), 5000);
        assert.ok('id' in response);
        assert.equal(response.id, id);
        assert.match(JSON.stringify(response), /TOO_LARGE/);
        assert.ok(Buffer.byteLength(JSON.stringify(response)) < 4096);
      }
      await discoverModern(harness);
    } finally {
      await harness.close();
      await cleanupTestRoot(root);
    }
  });
});

describe('Stdio subscription lease lifecycle (in-memory transport)', () => {
  it('STDIO-006: closing a listen frees a one-slot watcher budget', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioClient(tmpDir);
    try {
      const fileA = await writeTestFile(tmpDir, 'lease-a.txt', 'A');
      const fileB = await writeTestFile(tmpDir, 'lease-b.txt', 'B');
      const first = await harness.client.listen({
        resourceSubscriptions: [buildFileResourceUri(fileA)],
      });

      await first.close();

      const second = await harness.client.listen({
        resourceSubscriptions: [buildFileResourceUri(fileB)],
      });
      await second.close();
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-007: an SDK-rejected listen does not consume watcher capacity', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const invalidFile = await writeTestFile(tmpDir, 'invalid-listen.txt', 'invalid');
      const validFile = await writeTestFile(tmpDir, 'valid-listen.txt', 'valid');

      await discoverModern(harness);

      await harness.send({
        jsonrpc: '2.0',
        id: 'invalid',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(invalidFile), 42 as never],
          },
        },
      });
      const rejected = await harness.nextMessage();
      assert.ok('error' in rejected);

      await harness.send({
        jsonrpc: '2.0',
        id: 'valid',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(validFile)],
          },
        },
      });
      const acknowledged = await harness.nextMessage();
      assert.ok('method' in acknowledged, JSON.stringify(acknowledged));
      assert.strictEqual(acknowledged.method, 'notifications/subscriptions/acknowledged');
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-008: cancelling an accepted listen frees its watcher lease', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const fileA = await writeTestFile(tmpDir, 'cancel-a.txt', 'A');
      const fileB = await writeTestFile(tmpDir, 'cancel-b.txt', 'B');
      await discoverModern(harness);

      await harness.send({
        jsonrpc: '2.0',
        id: 'first',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(fileA)],
          },
        },
      });
      const firstAck = await harness.nextMessage();
      assert.ok('method' in firstAck);

      await harness.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'first' },
      });

      await harness.send({
        jsonrpc: '2.0',
        id: 'second',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(fileB)],
          },
        },
      });
      const secondAck = await harness.nextMessage();
      assert.ok('method' in secondAck, JSON.stringify(secondAck));
      assert.strictEqual(secondAck.method, 'notifications/subscriptions/acknowledged');
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-018: a listen naming more new URIs than remaining slots is rejected before the ack', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const fileA = await writeTestFile(tmpDir, 'over-a.txt', 'A');
      const fileB = await writeTestFile(tmpDir, 'over-b.txt', 'B');
      await discoverModern(harness);

      await harness.send({
        jsonrpc: '2.0',
        id: 'over',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(fileA), buildFileResourceUri(fileB)],
          },
        },
      });
      const rejection = await harness.nextMessage();
      assert.ok('error' in rejection, JSON.stringify(rejection));
      assert.strictEqual(rejection.error.code, ProtocolErrorCode.InvalidParams);
      assert.ok(
        rejection.error.message.includes('watcher slots remain (cap 1)'),
        rejection.error.message,
      );
      assert.ok(rejection.error.message.includes('Shorten the resourceSubscriptions list'));

      await harness.send({
        jsonrpc: '2.0',
        id: 'fits',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(fileA)],
          },
        },
      });
      const ack = await harness.nextMessage();
      assert.ok('method' in ack, JSON.stringify(ack));
      assert.strictEqual(ack.method, 'notifications/subscriptions/acknowledged');
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-019: re-listening an already watched URI at the cap is accepted', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const fileA = await writeTestFile(tmpDir, 'again-a.txt', 'A');
      await discoverModern(harness);

      for (const id of ['first', 'again']) {
        await harness.send({
          jsonrpc: '2.0',
          id,
          method: 'subscriptions/listen',
          params: {
            _meta: MODERN_META,
            notifications: {
              resourceSubscriptions: [buildFileResourceUri(fileA)],
            },
          },
        });
        const ack = await harness.nextMessage();
        assert.ok('method' in ack, JSON.stringify(ack));
        assert.strictEqual(ack.method, 'notifications/subscriptions/acknowledged');
      }
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-009: cancellation queued with a pending listen suppresses admission', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const fileA = await writeTestFile(tmpDir, 'pending-a.txt', 'A');
      const fileB = await writeTestFile(tmpDir, 'pending-b.txt', 'B');
      await discoverModern(harness);

      await harness.sendMany([
        {
          jsonrpc: '2.0',
          id: 'pending',
          method: 'subscriptions/listen',
          params: {
            _meta: MODERN_META,
            notifications: {
              resourceSubscriptions: [buildFileResourceUri(fileA)],
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 'pending' },
        },
      ]);

      await harness.send({
        jsonrpc: '2.0',
        id: 'after-pending-cancel',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(fileB)],
          },
        },
      });
      const acknowledged = await harness.nextMessage();
      assert.ok('method' in acknowledged, JSON.stringify(acknowledged));
      assert.strictEqual(acknowledged.method, 'notifications/subscriptions/acknowledged');
      assert.equal(
        acknowledged.params?._meta?.['io.modelcontextprotocol/subscriptionId'],
        'after-pending-cancel',
      );
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-010: shared URI listens release one lease per cancellation', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const sharedFile = await writeTestFile(tmpDir, 'shared.txt', 'shared');
      const otherFile = await writeTestFile(tmpDir, 'other.txt', 'other');
      const sharedUri = buildFileResourceUri(sharedFile);
      const otherUri = buildFileResourceUri(otherFile);
      await discoverModern(harness);

      for (const id of ['shared-1', 'shared-2']) {
        await harness.send({
          jsonrpc: '2.0',
          id,
          method: 'subscriptions/listen',
          params: {
            _meta: MODERN_META,
            notifications: { resourceSubscriptions: [sharedUri] },
          },
        });
        assert.ok('method' in (await harness.nextMessage()));
      }

      await harness.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'shared-1' },
      });
      await harness.send({
        jsonrpc: '2.0',
        id: 'blocked',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: { resourceSubscriptions: [otherUri] },
        },
      });
      const blocked = await harness.nextMessage();
      assert.ok('error' in blocked, JSON.stringify(blocked));
      assert.strictEqual(blocked.error.code, ProtocolErrorCode.InvalidParams);

      await harness.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'shared-2' },
      });
      await harness.send({
        jsonrpc: '2.0',
        id: 'released',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: { resourceSubscriptions: [otherUri] },
        },
      });
      const released = await harness.nextMessage();
      assert.ok('method' in released, JSON.stringify(released));
      assert.strictEqual(released.method, 'notifications/subscriptions/acknowledged');
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  const collisions: [string, (uri: string) => JSONRPCMessage][] = [
    [
      'STDIO-020: a request reusing an open listen ID is refused and keeps the lease',
      (_uri: string) => ({
        jsonrpc: '2.0',
        id: 'dup',
        method: 'tools/list',
        params: { _meta: MODERN_META },
      }),
    ],
    [
      'STDIO-021: a duplicate listen ID is refused and keeps the first lease',
      (uri: string) => ({
        jsonrpc: '2.0',
        id: 'dup',
        method: 'subscriptions/listen',
        params: { _meta: MODERN_META, notifications: { resourceSubscriptions: [uri] } },
      }),
    ],
    [
      'STDIO-022: a reused listen ID with an oversized progress token keeps the lease',
      (_uri: string) => ({
        jsonrpc: '2.0',
        id: 'dup',
        method: 'tools/list',
        params: {
          _meta: { ...MODERN_META, progressToken: 'p'.repeat(MAX_STDIO_REQUEST_ID_BYTES + 1) },
        },
      }),
    ],
  ];
  for (const [label, collide] of collisions) {
    it(label, async () => {
      const tmpDir = await createTestRoot();
      const harness = await createMemoryStdioServer(tmpDir);
      try {
        const sharedUri = buildFileResourceUri(await writeTestFile(tmpDir, 'shared.txt', 's'));
        const otherUri = buildFileResourceUri(await writeTestFile(tmpDir, 'other.txt', 'o'));
        await discoverModern(harness);

        await harness.send({
          jsonrpc: '2.0',
          id: 'dup',
          method: 'subscriptions/listen',
          params: { _meta: MODERN_META, notifications: { resourceSubscriptions: [sharedUri] } },
        });
        assert.ok('method' in (await harness.nextMessage()));

        await harness.send(collide(sharedUri));
        const collision = await harness.nextMessage();
        assert.ok('error' in collision, JSON.stringify(collision));
        assert.strictEqual(collision.id, 'dup');
        assert.strictEqual(collision.error.code, ProtocolErrorCode.InvalidRequest);

        await harness.send({
          jsonrpc: '2.0',
          id: 'other',
          method: 'subscriptions/listen',
          params: { _meta: MODERN_META, notifications: { resourceSubscriptions: [otherUri] } },
        });
        const blocked = await harness.nextMessage();
        assert.ok('error' in blocked, JSON.stringify(blocked));
        // The shared lease still holds the only watcher slot.
        assert.strictEqual(blocked.error.code, ProtocolErrorCode.InvalidParams);
      } finally {
        await harness.close();
        await cleanupTestRoot(tmpDir);
      }
    });
  }

  it('STDIO-011: an SDK version rejection releases an acquired watcher lease', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const rejectedFile = await writeTestFile(tmpDir, 'version-rejected.txt', 'rejected');
      const validFile = await writeTestFile(tmpDir, 'version-valid.txt', 'valid');
      await discoverModern(harness);

      await harness.send({
        jsonrpc: '2.0',
        id: 'unsupported-version',
        method: 'subscriptions/listen',
        params: {
          _meta: {
            ...MODERN_META,
            'io.modelcontextprotocol/protocolVersion': '1900-01-01',
          },
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(rejectedFile)],
          },
        },
      });
      const rejected = await harness.nextMessage();
      assert.ok('error' in rejected, JSON.stringify(rejected));
      assert.strictEqual(rejected.error.code, -32022);

      await harness.send({
        jsonrpc: '2.0',
        id: 'after-version-rejection',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: {
            resourceSubscriptions: [buildFileResourceUri(validFile)],
          },
        },
      });
      const acknowledged = await harness.nextMessage();
      assert.ok('method' in acknowledged, JSON.stringify(acknowledged));
      assert.strictEqual(acknowledged.method, 'notifications/subscriptions/acknowledged');
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  it('STDIO-013: a listen sent as the first modern request attaches its watcher', async () => {
    const tmpDir = await createTestRoot();
    const harness = await createMemoryStdioServer(tmpDir);
    try {
      const file = await writeTestFile(tmpDir, 'first-request-listen.txt', 'before');
      const uri = buildFileResourceUri(file);

      await harness.send({
        jsonrpc: '2.0',
        id: 'first-request-listen',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: { resourceSubscriptions: [uri] },
        },
      });
      const acknowledged = await harness.nextMessage();
      assert.ok('method' in acknowledged, JSON.stringify(acknowledged));
      assert.strictEqual(acknowledged.method, 'notifications/subscriptions/acknowledged');

      await writeFile(file, 'after');
      const updated = await within(harness.nextMessage(), 750);
      assert.ok('method' in updated, JSON.stringify(updated));
      assert.strictEqual(updated.method, 'notifications/resources/updated');
      assert.strictEqual(updated.params?.['uri'], uri);
    } finally {
      await harness.close();
      await cleanupTestRoot(tmpDir);
    }
  });

  for (const { testId, phase } of [
    { testId: 'STDIO-015', phase: 'active' },
    { testId: 'STDIO-016', phase: 'queued' },
  ]) {
    for (const targetListenId of ['target', 0]) {
      it(`${testId}: rejected cancellation request preserves ${phase} listen (${typeof targetListenId} ID)`, async () => {
        const tmpDir = await createTestRoot();
        const harness = await createMemoryStdioServer(tmpDir);
        try {
          const fileA = await writeTestFile(tmpDir, 'preserved-a.txt', 'before');
          const fileB = await writeTestFile(tmpDir, 'preserved-b.txt', 'B');
          const uriA = buildFileResourceUri(fileA);
          const uriB = buildFileResourceUri(fileB);
          await discoverModern(harness);

          const requests: JSONRPCMessage[] = [
            {
              jsonrpc: '2.0',
              id: targetListenId,
              method: 'subscriptions/listen',
              params: {
                _meta: MODERN_META,
                notifications: { resourceSubscriptions: [uriA] },
              },
            },
            {
              jsonrpc: '2.0',
              id: 'bad-cancel',
              method: 'notifications/cancelled',
              params: { _meta: MODERN_META, requestId: targetListenId },
            },
            {
              jsonrpc: '2.0',
              id: 'blocked',
              method: 'subscriptions/listen',
              params: {
                _meta: MODERN_META,
                notifications: { resourceSubscriptions: [uriB] },
              },
            },
          ];
          const seen = new Set<string>();
          const recordResponse = (message: JSONRPCMessage): void => {
            if ('method' in message) {
              assert.strictEqual(message.method, 'notifications/subscriptions/acknowledged');
              assert.strictEqual(
                message.params?._meta?.['io.modelcontextprotocol/subscriptionId'],
                targetListenId,
                'the rejected cancellation must not free the watcher slot for B',
              );
              assert.ok(!seen.has('listen'), 'duplicate listen acknowledgement');
              seen.add('listen');
              return;
            }
            assert.ok('error' in message, JSON.stringify(message));
            assert.ok(message.id === 'bad-cancel' || message.id === 'blocked');
            assert.strictEqual(
              message.error.code,
              message.id === 'bad-cancel'
                ? ProtocolErrorCode.MethodNotFound
                : ProtocolErrorCode.InvalidParams,
            );
            assert.ok(!seen.has(message.id), `duplicate response for ${message.id}`);
            seen.add(message.id);
          };

          if (phase === 'active') {
            for (const request of requests) {
              await harness.send(request);
              recordResponse(await within(harness.nextMessage(), 5000));
            }
          } else {
            await harness.sendMany(requests);
            for (let remaining = requests.length; remaining > 0; remaining -= 1) {
              recordResponse(await within(harness.nextMessage(), 5000));
            }
          }
          assert.deepStrictEqual([...seen].sort(), ['bad-cancel', 'blocked', 'listen']);

          await writeFile(fileA, 'after rejected cancellation');
          const updated = await within(harness.nextMessage(), 5000);
          assert.ok('method' in updated, JSON.stringify(updated));
          assert.strictEqual(updated.method, 'notifications/resources/updated');
          assert.strictEqual(updated.params?.['uri'], uriA);
          assert.strictEqual(
            updated.params?._meta?.['io.modelcontextprotocol/subscriptionId'],
            targetListenId,
          );

          await harness.send({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: targetListenId },
          });
          await harness.send({
            jsonrpc: '2.0',
            id: 'released',
            method: 'subscriptions/listen',
            params: {
              _meta: MODERN_META,
              notifications: { resourceSubscriptions: [uriB] },
            },
          });
          const released = await within(harness.nextMessage(), 5000);
          assert.ok('method' in released, JSON.stringify(released));
          assert.strictEqual(released.method, 'notifications/subscriptions/acknowledged');
          assert.strictEqual(
            released.params?._meta?.['io.modelcontextprotocol/subscriptionId'],
            'released',
          );
        } finally {
          await harness.close();
          await cleanupTestRoot(tmpDir);
        }
      });
    }
  }
});
