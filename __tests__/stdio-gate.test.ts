import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  ALL_REGISTERED_TOOL_NAMES,
  cleanupTestRoot,
  createMemoryStdioClient,
  createMemoryStdioServer,
  createTestRoot,
  modernClientMeta,
} from './helpers.ts';
import './watcher-cap-one.ts';

const MODERN_META = modernClientMeta('memory-stdio-test');

async function discoverModern(harness: Awaited<ReturnType<typeof createMemoryStdioServer>>) {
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

describe('stdio Listen gate (in-memory transport)', () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await createTestRoot();
  });

  after(async () => {
    if (tmpDir) await cleanupTestRoot(tmpDir);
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
