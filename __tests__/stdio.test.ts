import { Client, type McpSubscription } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isNodeError } from '../src/core/errors.ts';
import { buildFileResourceUri } from '../src/core/file-uri.ts';
import { MIB } from '../src/core/util.ts';
import { MUTATING_TOOL_NAMES } from '../src/tools/index.ts';
import {
  ALL_REGISTERED_TOOL_NAMES,
  cleanupTestRoot,
  createRawStdioServer,
  createStdioClient,
  createTestHttpHarness,
  createTestRoot,
  firstTextBlock,
  modernClientMeta,
  waitFor,
  writeTestFile,
} from './helpers.ts';

const MODERN_META = modernClientMeta('raw-stdio-test');

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([
    p,
    setTimeout(ms).then(() => {
      throw new Error(`operation did not settle within ${ms}ms`);
    }),
  ]);

describe('Stdio Transport (real subprocess)', () => {
  let tmpDir: string;
  let harness: Awaited<ReturnType<typeof createStdioClient>>;
  const subscriptions: McpSubscription[] = [];

  before(async () => {
    tmpDir = await createTestRoot();
    harness = await createStdioClient(tmpDir);
  });

  after(async () => {
    for (const s of subscriptions) await s.close().catch(() => {});
    if (harness) await harness.close();
    if (tmpDir) await cleanupTestRoot(tmpDir);
  });

  it('STDIO-001: lists all tools over a real stdio subprocess', async () => {
    const tools = await harness.client.listTools();
    assert.strictEqual(tools.tools.length, ALL_REGISTERED_TOOL_NAMES.length);
  });

  it('STDIO-017: a create at the advertised file limit fits one stdio message', async () => {
    // 10 MiB of short lines: every "\n" doubles under JSON escaping, so the
    // wire message is ~1.2× the content and over the SDK's default 10 MB
    // buffer — the case the derived bound exists for.
    const content = 'line\n'.repeat((10 * MIB) / 5);
    const target = join(tmpDir, 'at-limit.txt');
    const result = await harness.client.callTool({
      name: 'create',
      arguments: { files: [{ path: target, content }] },
    });
    assert.notStrictEqual(result.isError, true, JSON.stringify(result.content));
    const stats = await stat(target);
    assert.strictEqual(stats.size, content.length);
  });

  it('STDIO-002: reads a file over a real stdio subprocess', async () => {
    const filePath = await writeTestFile(tmpDir, 'stdio.txt', 'stdio content');
    const result = await harness.client.callTool({
      name: 'read',
      arguments: { path: filePath },
    });
    assert.notStrictEqual(result.isError, true);
    assert.ok(firstTextBlock(result).text?.includes('stdio content'));
  });

  it('STDIO-012: pagination snapshots survive separate stdio requests', async () => {
    const pageDir = join(tmpDir, 'stdio-pages');
    await writeTestFile(pageDir, 'alpha.txt', 'alpha');
    await writeTestFile(pageDir, 'bravo.txt', 'bravo');

    const first = await harness.client.callTool({
      name: 'list',
      arguments: { path: pageDir, maxEntries: 1 },
    });
    const cursor = (first._meta as { nextCursor?: string }).nextCursor;
    assert.ok(cursor);

    const second = await harness.client.callTool({
      name: 'list',
      arguments: { path: pageDir, maxEntries: 10, cursor },
    });
    assert.notStrictEqual(second.isError, true);
    assert.deepStrictEqual(
      (second._meta as { entries?: { name: string }[] }).entries?.map((entry) => entry.name),
      ['bravo.txt'],
    );
  });

  it('a legacy client can call a tool on its declared root straight after connecting', async () => {
    const dir = await createTestRoot();
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const entryPath = join(repoRoot, 'src', 'index.ts');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entryPath],
      cwd: repoRoot,
      env: getDefaultEnvironment(),
    });
    const client = new Client(
      { name: 'stdio-legacy-roots-test', version: '1.0.0' },
      { capabilities: { roots: {} } },
    );
    try {
      await writeFile(join(dir, 'a.txt'), 'hello');
      client.setRequestHandler('roots/list', async () => {
        await setTimeout(150); // slower than the tool call that follows connect()
        return { roots: [{ uri: pathToFileURL(dir).href, name: 'workspace' }] };
      });
      await client.connect(transport);
      assert.strictEqual(client.getProtocolEra(), 'legacy');
      const result = await client.callTool({
        name: 'stat',
        arguments: { path: join(dir, 'a.txt') },
      });
      assert.notStrictEqual(result.isError, true);
    } finally {
      await client.close();
      await transport.close();
      await cleanupTestRoot(dir);
    }
  });
});

// argv-only behaviour: these flags are read by parseArgs before any server
// exists, so the only honest coverage spawns a real process with them set.
describe('Stdio CLI flags (real subprocess)', () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await createTestRoot();
  });

  after(async () => {
    if (tmpDir) await cleanupTestRoot(tmpDir);
  });

  it('STDIO-CLI-001: --read-only unregisters every mutating tool', async () => {
    const harness = await createStdioClient(tmpDir, {}, ['--read-only']);
    try {
      const names = (await harness.client.listTools()).tools.map((t) => t.name);
      for (const mutating of MUTATING_TOOL_NAMES) {
        assert.ok(
          !names.includes(mutating),
          `${mutating} must not be registered under --read-only`,
        );
      }
      assert.ok(names.includes('read'));
      assert.ok(names.includes('list_roots'));
    } finally {
      await harness.close();
    }
  });

  it('STDIO-CLI-002: --root-boundary denies a path that escapes the boundary', async () => {
    const harness = await createStdioClient(tmpDir, {}, ['--root-boundary', tmpDir]);
    try {
      const result = await harness.client.callTool({
        name: 'read',
        arguments: { path: join(tmpDir, '../../../../etc/shadow') },
      });
      assert.strictEqual(result.isError, true);
      const [first] = (result._meta as { results?: { error?: { code?: string } }[] }).results ?? [];
      assert.strictEqual(first?.error?.code, 'ACCESS_DENIED');
    } finally {
      await harness.close();
    }
  });

  it('STDIO-CLI-003: --root-boundary drops a positional root outside the boundary', async () => {
    const outside = await createTestRoot();
    const harness = await createStdioClient(tmpDir, {}, ['--root-boundary', tmpDir, outside]);
    try {
      const roots = await harness.client.callTool({ name: 'list_roots', arguments: {} });
      const listed = (roots.structuredContent as { roots: string[] }).roots;
      assert.ok(
        listed.some((r) => r.toLowerCase() === tmpDir.toLowerCase()),
        'in-boundary root stays',
      );
      assert.ok(
        !listed.some((r) => r.toLowerCase() === outside.toLowerCase()),
        'outside root is dropped',
      );
    } finally {
      await harness.close();
      await cleanupTestRoot(outside);
    }
  });
});

describe('Stdio subscription lease lifecycle', () => {
  it('STDIO-014: buffer overflow releases watchers and exits with stdin still open', async () => {
    const root = await createTestRoot();
    const harness = await createRawStdioServer(root, { FS_MAX_FILE_SIZE: String(MIB) });
    const pipeErrors: Error[] = [];
    let stderr = '';
    harness.child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    harness.child.stdin.on('error', (error: Error) => pipeErrors.push(error));
    try {
      const file = await writeTestFile(root, 'overflow.txt', 'watched');
      await harness.send({
        jsonrpc: '2.0',
        id: 'overflow-listen',
        method: 'subscriptions/listen',
        params: {
          _meta: MODERN_META,
          notifications: { resourceSubscriptions: [buildFileResourceUri(file)] },
        },
      });
      const acknowledged = await within(harness.nextMessage(), 5000);
      assert.ok('method' in acknowledged, JSON.stringify(acknowledged));
      assert.equal(acknowledged.method, 'notifications/subscriptions/acknowledged');
      assert.equal(
        acknowledged.params?._meta?.['io.modelcontextprotocol/subscriptionId'],
        'overflow-listen',
      );

      const exited = once(harness.child, 'exit');
      // No newline, stdin end, or drain wait: overflow itself must close the connection.
      // 3 × FS_MAX_FILE_SIZE + 1 MiB is the bound stdio.ts derives; one byte over.
      harness.child.stdin.write(Buffer.alloc(4 * MIB + 1, 'x'));
      await waitFor(() => stderr.includes('ReadBuffer exceeded maximum size'), 3000);
      assert.match(stderr, /ReadBuffer exceeded maximum size/);
      assert.match(stderr, /exceeded 4194304 bytes .*Split the write/);
      assert.deepEqual(
        await within(exited, 5000),
        [0, null],
        'the subscribed child must exit naturally after overflow',
      );
      assert.equal(harness.child.stdin.writableEnded, false);
      await within(harness.close(), 1000);
      await within(harness.close(), 1000);
      for (const error of pipeErrors) {
        assert.ok(isNodeError(error));
        assert.ok(error.code !== undefined);
        assert.ok(
          ['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED'].includes(error.code),
          error.message,
        );
      }
    } finally {
      if (harness.child.exitCode === null && harness.child.signalCode === null) {
        harness.child.kill();
      }
      await within(harness.close(), 3000);
      await cleanupTestRoot(root);
    }
  });
});

// The in-memory harness never applies backpressure, so one near-limit result
// must still cross the real stdout pipe, where the SDK's send waits for drain.
describe('Stdio near-limit result over real stdout', () => {
  it('a ~9.5 MiB read result crosses the stdout pipe intact', async () => {
    const root = await createTestRoot();
    const harness = await createRawStdioServer(root);
    try {
      const file = await writeTestFile(root, 'near-limit.txt', 'x'.repeat(9.5 * MIB));
      await harness.send({
        jsonrpc: '2.0',
        id: 'discover',
        method: 'server/discover',
        params: { _meta: MODERN_META },
      });
      const discovered = await within(harness.nextMessage(), 5000);
      assert.ok('result' in discovered, JSON.stringify(discovered));

      await harness.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: file }, _meta: MODERN_META },
      });
      const response = await within(harness.nextMessage(), 10_000);
      assert.ok('result' in response, JSON.stringify(response).slice(0, 200));
      assert.equal(response.id, 1);
      const bytes = Buffer.byteLength(JSON.stringify(response));
      assert.ok(bytes > 9.5 * MIB && bytes < 10 * MIB, `wire response: ${String(bytes)} bytes`);
    } finally {
      await harness.close();
      await cleanupTestRoot(root);
    }
  });
});

describe('H5: a read whose encoded result exceeds the transport buffer errors cleanly', () => {
  let tmpDir: string;
  let harness: Awaited<ReturnType<typeof createStdioClient>>;

  before(async () => {
    tmpDir = await createTestRoot();
    harness = await createStdioClient(tmpDir);
  });
  after(async () => {
    await harness.close();
    await cleanupTestRoot(tmpDir);
  });

  it('a ~9.9 MiB full read fails TOO_LARGE and the connection survives', async () => {
    // Under the 10 MiB file-size limit (full read allowed), but every "\n"
    // doubles under JSON escaping, so the serialized result clears the SDK
    // client's 10 MiB ReadBuffer. Without the outbound cap this drops the
    // session; with it, a small TOO_LARGE comes back and head still works.
    const big = join(tmpDir, 'too-big-to-return.txt');
    await writeFile(big, 'line\n'.repeat(Math.floor((9.9 * 1024 * 1024) / 5)));

    const full = await harness.client.callTool({ name: 'read', arguments: { path: big } });
    assert.strictEqual(full.isError, true, JSON.stringify(full.content).slice(0, 200));
    assert.match(firstTextBlock(full).text ?? '', /TOO_LARGE/);
    assert.match(firstTextBlock(full).text ?? '', /head|tail|startLine/);

    const head = await harness.client.callTool({
      name: 'read',
      arguments: { path: big, head: 10 },
    });
    assert.notStrictEqual(head.isError, true, 'connection survived; head still works');
    assert.ok(firstTextBlock(head).text?.includes('line'));
  });

  it('the same ~9.9 MiB read still succeeds over HTTP, which has no ReadBuffer frame limit', async () => {
    // The stdio cap must not shrink what a direct HTTP read returns: HTTP
    // streams the response with no 10 MiB framing. This guards against the
    // cap being applied transport-blind.
    const httpTmp = await createTestRoot();
    const http = await createTestHttpHarness([httpTmp]);
    try {
      const big = join(httpTmp, 'big-over-http.txt');
      await writeFile(big, 'line\n'.repeat(Math.floor((9.9 * 1024 * 1024) / 5)));
      const result = await http.client.callTool({ name: 'read', arguments: { path: big } });
      assert.notStrictEqual(result.isError, true, 'HTTP returns the large read, not TOO_LARGE');
      assert.ok((firstTextBlock(result).text ?? '').startsWith('line\n'));
    } finally {
      await http.close();
      await cleanupTestRoot(httpTmp);
    }
  });
});
