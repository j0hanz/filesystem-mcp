import assert from 'node:assert/strict';
import type { OutgoingHttpHeaders, Server } from 'node:http';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { afterEach, describe, it } from 'node:test';

import type { Request, Response } from 'express';

import { createEndpointApp, type EndpointPolicy } from '../src/transport/http-policy.ts';

const base: EndpointPolicy = {
  httpHost: '127.0.0.1',
  apiKey: 'k'.repeat(16),
  allowedHosts: ['127.0.0.1'],
  allowedOriginHostnames: [],
  publicUrl: undefined,
  rateLimitRpm: 1,
  trustProxy: undefined,
};

const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

/** Serve `createEndpointApp(policy, stub)`; the stub counts calls and answers 200. */
async function serve(policy: EndpointPolicy) {
  let routeCalls = 0;
  const endpoint = createEndpointApp(policy, (_req: Request, res: Response) => {
    routeCalls++;
    res.status(200).json({ jsonrpc: '2.0', id: 1, result: {} });
    return Promise.resolve();
  });
  const server: Server = createServer(endpoint.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint,
    routeCalls: () => routeCalls,
    /** POST /mcp with a valid bearer and JSON body unless `headers` overrides them. */
    post: (headers: OutgoingHttpHeaders = {}, body = PING) =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/mcp',
            method: 'POST',
            headers: {
              Authorization: `Bearer ${base.apiKey ?? ''}`,
              'Content-Type': 'application/json',
              ...headers,
            },
          },
          (res) => {
            void text(res).then(() => resolve(res.statusCode), reject);
          },
        );
        req.on('error', reject);
        req.end(body);
      }),
    close: async () => {
      endpoint.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('createEndpointApp runs its checks in order', () => {
  let open: Awaited<ReturnType<typeof serve>> | undefined;

  afterEach(async () => {
    await open?.close();
    open = undefined;
  });

  it('a foreign Host is refused before the rate limiter counts it', async () => {
    open = await serve(base);
    assert.equal(await open.post({ Host: 'evil.example' }), 403);
    assert.equal(await open.post(), 200);
    assert.equal(await open.post(), 429);
  });

  it('a foreign Origin is refused before the rate limiter counts it', async () => {
    open = await serve(base);
    assert.equal(await open.post({ Origin: 'https://evil.example' }), 403);
    assert.equal(await open.post(), 200);
  });

  it('an unauthenticated JSON request never reaches the route', async () => {
    open = await serve({ ...base, rateLimitRpm: 100 });
    assert.equal(await open.post({ Authorization: '' }), 401);
    assert.equal(open.routeCalls(), 0);
  });

  it('the rate limiter runs before auth', async () => {
    open = await serve(base);
    assert.equal(await open.post(), 200);
    assert.equal(await open.post({ Authorization: `Bearer ${'x'.repeat(16)}` }), 429);
  });

  it('a non-JSON content type is answered 415 after auth', async () => {
    open = await serve({ ...base, rateLimitRpm: 100 });
    assert.equal(await open.post({ 'Content-Type': 'text/plain' }), 415);
    assert.equal(open.routeCalls(), 0);
  });

  it('close is idempotent', async () => {
    open = await serve(base);
    open.endpoint.close();
    assert.doesNotThrow(() => {
      open?.endpoint.close();
    });
  });
});
