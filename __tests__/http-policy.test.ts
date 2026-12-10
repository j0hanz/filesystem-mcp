import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect, createServer as createProbeServer } from 'node:net';
import { describe, it } from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import { ErrorCode } from '../src/core/errors.ts';
import { MIB, splitCsvList } from '../src/core/util.ts';
import {
  assertHttpBindingPolicy,
  assertHttpHostPolicy,
  bearerAuthMiddleware,
  computeAllowedOriginHostnames,
  corsMiddleware,
  createBodyBudget,
  createRateLimiter,
  formatHttpHost,
  isLoopbackHttpHost,
  isOriginAllowed,
  protectedResourceUrl,
  resolveAllowedHosts,
  resolveEndpointPolicy,
  resolveTrustProxySetting,
  validateBearerAuthorization,
} from '../src/transport/http-policy.ts';
import { startHttpServer } from '../src/transport/http.ts';
import {
  cleanupTestRoot,
  createTestRoot,
  fsErrorMatcher,
  TEST_API_KEY,
  withEnv,
} from './helpers.ts';

interface MockResponse {
  statusCode?: number;
  headers: Record<string, string>;
  body?: string;
  ended: boolean;
  closed?: boolean;
  destroyed?: boolean;
  header(name: string, value: string): MockResponse;
  set(headers: Record<string, string>): MockResponse;
  status(code: number): MockResponse;
  json(body: unknown): MockResponse;
  end(): MockResponse;
}

class MockResponseEmitter extends EventEmitter implements MockResponse {
  statusCode?: number;
  headers: Record<string, string> = {};
  body?: string;
  ended = false;
  closed = false;
  destroyed = false;

  header(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }

  set(headers: Record<string, string>): this {
    for (const [k, v] of Object.entries(headers)) {
      this.headers[k.toLowerCase()] = v;
    }
    return this;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(body: unknown): this {
    this.headers['content-type'] = 'application/json; charset=utf-8';
    this.body = JSON.stringify(body);
    this.ended = true;
    return this;
  }

  end(): this {
    this.ended = true;
    return this;
  }
}

function createMockResponse(): Response & MockResponse & EventEmitter {
  return new MockResponseEmitter() as unknown as Response & MockResponse & EventEmitter;
}

function createMockRequest(
  options: {
    headers?: Record<string, string | undefined>;
    ip?: string;
    remoteAddress?: string;
    method?: string;
    path?: string;
  } = {},
): Request {
  const headers = options.headers ?? {};
  return {
    headers,
    ip: options.ip,
    socket: {
      remoteAddress: options.remoteAddress ?? options.ip ?? '127.0.0.1',
    },
    method: options.method,
    path: options.path,
  } as unknown as Request;
}

describe('HTTP Policy & Security', () => {
  describe('validateBearerAuthorization (TC-SEC-021 - TC-SEC-024)', () => {
    const validKey = 'super-secret-api-key-123456';

    it('TC-SEC-021: Validates correct Bearer authorization token', () => {
      const isValid = validateBearerAuthorization(validKey, `Bearer ${validKey}`);
      assert.strictEqual(isValid, true, 'Matching Bearer token should be accepted');

      // Key with whitespace trimming
      assert.strictEqual(
        validateBearerAuthorization(`  ${validKey}  `, `Bearer ${validKey}`),
        true,
        'API key with surrounding whitespace should be trimmed and accepted',
      );
      assert.strictEqual(
        validateBearerAuthorization(validKey, `Bearer   ${validKey}   `),
        true,
        'Auth header token with whitespace should be trimmed and accepted',
      );
    });

    it('TC-SEC-022: Rejects wrong Bearer authorization token', () => {
      assert.strictEqual(
        validateBearerAuthorization(validKey, 'Bearer wrong-key-here-123456'),
        false,
        'Incorrect Bearer token should be rejected',
      );
      assert.strictEqual(
        validateBearerAuthorization(validKey, `Bearer ${validKey.slice(0, -1)}`),
        false,
        'Partially matching Bearer token should be rejected',
      );
    });

    it('TC-SEC-023: Rejects missing or non-string authorization headers', () => {
      assert.strictEqual(validateBearerAuthorization(validKey, undefined), false);
      assert.strictEqual(validateBearerAuthorization(validKey, null), false);
      assert.strictEqual(validateBearerAuthorization(validKey, 12345), false);
      assert.strictEqual(validateBearerAuthorization(validKey, {}), false);
      assert.strictEqual(validateBearerAuthorization(validKey, ''), false);
    });

    it('TC-SEC-024b: the auth scheme name is case-insensitive', () => {
      for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
        assert.strictEqual(
          validateBearerAuthorization(validKey, `${scheme} ${validKey}`),
          true,
          scheme,
        );
      }
      assert.strictEqual(validateBearerAuthorization(validKey, 'bearer wrong-key'), false);
    });

    it('TC-SEC-024: Rejects invalid auth schemes, empty keys, and oversized tokens', () => {
      assert.strictEqual(
        validateBearerAuthorization(validKey, `Basic ${validKey}`),
        false,
        'Basic scheme should be rejected',
      );
      assert.strictEqual(
        validateBearerAuthorization(validKey, `Token ${validKey}`),
        false,
        'Token scheme should be rejected',
      );
      assert.strictEqual(
        validateBearerAuthorization(validKey, 'Bearer'),
        false,
        'Bearer without token should be rejected',
      );
      assert.strictEqual(
        validateBearerAuthorization(validKey, 'Bearer   '),
        false,
        'Bearer with only spaces should be rejected',
      );
      assert.strictEqual(
        validateBearerAuthorization('', `Bearer ${validKey}`),
        false,
        'Empty configured API key should reject all tokens',
      );
      assert.strictEqual(
        validateBearerAuthorization('   ', `Bearer ${validKey}`),
        false,
        'Whitespace-only configured API key should reject all tokens',
      );

      const oversizedToken = `Bearer ${'a'.repeat(4097)}`;
      assert.strictEqual(
        validateBearerAuthorization(validKey, oversizedToken),
        false,
        'Token exceeding maximum length (4096 chars) should be rejected',
      );
    });
  });

  describe('bearerAuthMiddleware (TC-SEC-038 - TC-SEC-040)', () => {
    const secureKey = 'secure-key-16-characters-long';

    it('TC-SEC-038: calls next() when no API key is configured', () => {
      const mw = bearerAuthMiddleware(undefined, false);
      const req = createMockRequest();
      const res = createMockResponse();
      let nextCalled = false;
      mw(req, res, () => {
        nextCalled = true;
      });
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(res.statusCode, undefined);
    });

    it('TC-SEC-039: calls next() for a matching Bearer token, 401 otherwise', () => {
      const mw = bearerAuthMiddleware(secureKey, false);

      // Matching bearer -> next()
      const okReq = createMockRequest({ headers: { authorization: `Bearer ${secureKey}` } });
      const okRes = createMockResponse();
      let okNext = false;
      mw(okReq, okRes, () => {
        okNext = true;
      });
      assert.strictEqual(okNext, true);
      assert.strictEqual(okRes.statusCode, undefined);
      // okReq is `as unknown as Request`; read auth back the same way.
      const auth = (okReq as unknown as { auth?: { clientId: string; scopes: string[] } }).auth;
      assert.ok(auth, 'matching bearer must attach req.auth for toNodeHandler to forward');
      assert.strictEqual(auth.clientId, 'api-key');
      assert.deepStrictEqual(auth.scopes, []);

      // Wrong bearer -> 401 JSON-RPC error
      const badReq = createMockRequest({
        headers: { authorization: 'Bearer wrong-key-here-123456' },
      });
      const badRes = createMockResponse();
      let badNext = false;
      mw(badReq, badRes, () => {
        badNext = true;
      });
      assert.strictEqual(badNext, false);
      assert.strictEqual(badRes.statusCode, 401);
      // `res.json` adds the charset; every refusal this server sends carries it.
      assert.strictEqual(badRes.headers['content-type'], 'application/json; charset=utf-8');
      assert.ok(badRes.headers['www-authenticate'], 'WWW-Authenticate header should be present');
      const body = JSON.parse(badRes.body ?? '{}');
      assert.strictEqual(body.jsonrpc, '2.0');
      assert.strictEqual(body.error.code, -32000);
    });

    it('TC-SEC-040: returns 401 when the Authorization header is missing', () => {
      const mw = bearerAuthMiddleware(secureKey, false);
      const req = createMockRequest({ headers: {} });
      const res = createMockResponse();
      let nextCalled = false;
      mw(req, res, () => {
        nextCalled = true;
      });
      assert.strictEqual(nextCalled, false);
      assert.strictEqual(res.statusCode, 401);
      assert.ok(res.headers['www-authenticate']);
    });
  });

  describe('assertHttpBindingPolicy (TC-SEC-025 - TC-SEC-027)', () => {
    const secureKey = 'secure-key-16-characters-long';
    const shortKey = 'short-key';

    it('TC-SEC-025: Loopback binding is allowed without key or with secure key', () => {
      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('127.0.0.1', undefined);
      }, 'Loopback 127.0.0.1 allowed without key');

      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('localhost', undefined);
      }, 'Loopback localhost allowed without key');

      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('[::1]', undefined);
      }, 'Loopback [::1] allowed without key');

      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('127.0.0.1', secureKey);
      }, 'Loopback allowed with secure key');
    });

    it('TC-SEC-026: Non-loopback binding is rejected without key, allowed with secure key', () => {
      assert.throws(
        () => assertHttpBindingPolicy('0.0.0.0', undefined),
        fsErrorMatcher(
          ErrorCode.PERMISSION_DENIED,
          /Refusing to bind HTTP server to non-loopback host[\s\S]*FS_API_KEY/,
        ),
        '0.0.0.0 without key should throw PERMISSION_DENIED',
      );

      assert.throws(
        () => assertHttpBindingPolicy('192.168.1.100', undefined),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED),
        'Private IP without key should throw PERMISSION_DENIED',
      );

      assert.throws(
        () => assertHttpBindingPolicy('example.com', undefined),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED),
        'Domain host without key should throw PERMISSION_DENIED',
      );

      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('0.0.0.0', secureKey);
      }, '0.0.0.0 with secure key should be allowed');

      assert.doesNotThrow(() => {
        assertHttpBindingPolicy('192.168.1.100', secureKey);
      }, '192.168.1.100 with secure key should be allowed');
    });

    it('TC-SEC-027: Rejects short API key (<16 chars) on both loopback and non-loopback hosts', () => {
      assert.throws(
        () => assertHttpBindingPolicy('127.0.0.1', shortKey),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED, /FS_API_KEY[\s\S]*insecure/),
        'Loopback with insecure key should throw PERMISSION_DENIED',
      );

      assert.throws(
        () => assertHttpBindingPolicy('0.0.0.0', shortKey),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED),
        'Non-loopback with insecure key should throw PERMISSION_DENIED',
      );

      assert.throws(
        () => assertHttpBindingPolicy('localhost', '123456789012345'), // 15 characters
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED),
        '15-character key should be rejected as insecure',
      );
    });
  });

  describe('CORS and Origin Policy (TC-SEC-028 - TC-SEC-031)', () => {
    for (const method of ['POST', 'OPTIONS']) {
      for (const origin of ['http://localhost:3000', 'https://untrusted.example', undefined]) {
        it(`SDK-AUDIT-CORS-001: ${method} exposes recovery headers only for allowed origins (${origin ?? 'absent'})`, () => {
          const req = createMockRequest({
            method,
            path: '/',
            headers: origin === undefined ? {} : { origin },
          });
          const res = createMockResponse();

          corsMiddleware(['localhost'])(req, res, () => {});

          const allowed = origin === 'http://localhost:3000';
          assert.strictEqual(
            res.headers['access-control-expose-headers'],
            allowed ? 'WWW-Authenticate, Retry-After' : undefined,
          );
          assert.strictEqual(
            res.headers['access-control-allow-origin'],
            allowed ? origin : undefined,
          );
          assert.strictEqual(res.headers['vary'], allowed ? 'Origin' : undefined);
        });
      }
    }

    it('TC-SEC-028: isOriginAllowed on the loopback default accepts localhost origins and rejects spoofed ones', () => {
      assert.strictEqual(isOriginAllowed('http://localhost', []), true);
      assert.strictEqual(isOriginAllowed('http://localhost:3000', []), true);
      assert.strictEqual(isOriginAllowed('https://127.0.0.1:8080', []), true);
      assert.strictEqual(isOriginAllowed('http://[::1]:5173', []), true);
      assert.strictEqual(isOriginAllowed('https://localhost', []), true);

      assert.strictEqual(isOriginAllowed('http://localhost.attacker.com', []), false);
      assert.strictEqual(isOriginAllowed('http://127.0.0.1.attacker.com', []), false);
      assert.strictEqual(isOriginAllowed('http://evil.com', []), false);
      assert.strictEqual(isOriginAllowed('http://evil.com/localhost', []), false);
      assert.strictEqual(isOriginAllowed('file:///etc/passwd', []), false);
      assert.strictEqual(isOriginAllowed('null', []), false);
      assert.strictEqual(isOriginAllowed('', []), false);
    });

    it('TC-SEC-029: computeAllowedOriginHostnames parses env list or defaults to localhost hostnames', () => {
      const parsed = computeAllowedOriginHostnames('app.example.com, dashboard.internal');
      assert.deepStrictEqual(parsed, ['app.example.com', 'dashboard.internal']);

      const trimmed = computeAllowedOriginHostnames('  app.example.com  ,   ');
      assert.deepStrictEqual(trimmed, ['app.example.com']);

      const defaults = computeAllowedOriginHostnames(undefined);
      assert.deepStrictEqual(defaults, ['localhost', '127.0.0.1', '[::1]']);

      const emptyDefaults = computeAllowedOriginHostnames('');
      assert.deepStrictEqual(emptyDefaults, ['localhost', '127.0.0.1', '[::1]']);

      const spaceDefaults = computeAllowedOriginHostnames(' , ');
      assert.deepStrictEqual(spaceDefaults, []);
    });

    it('TC-SEC-030: isOriginAllowed accepts exactly the configured list, localhost only by default', () => {
      assert.strictEqual(isOriginAllowed('https://app.example.com', ['app.example.com']), true);
      assert.strictEqual(
        isOriginAllowed('https://app.example.com:8443', ['app.example.com']),
        true,
      );
      // A configured list replaces the loopback default, exactly as the SDK
      // Origin gate treats `allowedOrigins` — it 403s these before CORS runs.
      assert.strictEqual(isOriginAllowed('http://127.0.0.1:8080', ['app.example.com']), false);
      assert.strictEqual(isOriginAllowed('http://localhost:5173', ['app.example.com']), false);
      assert.strictEqual(
        isOriginAllowed('http://localhost:5173', ['localhost', 'app.example.com']),
        true,
      );

      assert.strictEqual(isOriginAllowed('https://attacker.com', ['app.example.com']), false);
      assert.strictEqual(isOriginAllowed('https://attacker.com', []), false);
      assert.strictEqual(isOriginAllowed('not-a-valid-url', ['app.example.com']), false);
    });

    it('TC-SEC-030b: an allowlist entry may be a lowercase <scheme>://* or a bare extension ID', () => {
      // Firefox extension IDs differ per install, so the scheme wildcard is
      // the only way to admit one; Chromium IDs are stable, so the ID alone
      // (the origin's hostname) admits exactly that extension.
      assert.strictEqual(isOriginAllowed('moz-extension://abc123', ['moz-extension://*']), true);
      assert.strictEqual(
        isOriginAllowed('chrome-extension://abcdefghijkl', ['abcdefghijkl']),
        true,
      );
      // The wildcard is scheme-exact and lowercase-only.
      assert.strictEqual(
        isOriginAllowed('chrome-extension://abc123', ['moz-extension://*']),
        false,
      );
      assert.strictEqual(isOriginAllowed('moz-extension://abc123', ['MOZ-EXTENSION://*']), false);
      // Web schemes never wildcard: sites are listed by hostname.
      assert.strictEqual(isOriginAllowed('https://evil.com', ['https://*']), false);
      assert.strictEqual(isOriginAllowed('http://evil.com', ['http://*']), false);
      // The env parser passes such entries through untouched.
      assert.deepStrictEqual(computeAllowedOriginHostnames('app.example.com, moz-extension://*'), [
        'app.example.com',
        'moz-extension://*',
      ]);
    });

    it('TC-SEC-031: corsMiddleware responds to OPTIONS requests with appropriate CORS headers', () => {
      const handler = corsMiddleware(['localhost', 'app.example.com']);

      // 1. Allowed localhost origin
      const reqLocalhost = createMockRequest({
        method: 'OPTIONS',
        path: '/',
        headers: { origin: 'http://localhost:3000' },
      });
      const resLocalhost = createMockResponse();
      handler(reqLocalhost, resLocalhost, () => {});

      assert.strictEqual(resLocalhost.statusCode, 204);
      assert.strictEqual(resLocalhost.ended, true);
      assert.strictEqual(
        resLocalhost.headers['access-control-allow-origin'],
        'http://localhost:3000',
      );
      assert.strictEqual(resLocalhost.headers['vary'], 'Origin');
      assert.strictEqual(resLocalhost.headers['access-control-allow-methods'], 'POST, OPTIONS');
      // Pins the SEP-2243 standard headers (mcp-protocol-version, mcp-method,
      // mcp-name): the SDK sends all three on every modern request POST and
      // createMcpHandler requires them, so a stale allow-list breaks every
      // browser client. mcp-session-id must NOT reappear (2025-era only).
      assert.strictEqual(
        resLocalhost.headers['access-control-allow-headers'],
        'Content-Type, Authorization, mcp-protocol-version, mcp-method, mcp-name',
      );

      // 2. Allowed remote origin
      const reqRemote = createMockRequest({
        method: 'OPTIONS',
        path: '/',
        headers: { origin: 'https://app.example.com' },
      });
      const resRemote = createMockResponse();
      handler(reqRemote, resRemote, () => {});

      assert.strictEqual(resRemote.statusCode, 204);
      assert.strictEqual(
        resRemote.headers['access-control-allow-origin'],
        'https://app.example.com',
      );
      assert.strictEqual(resRemote.headers['vary'], 'Origin');

      // 3. Disallowed origin
      const reqDisallowed = createMockRequest({
        method: 'OPTIONS',
        path: '/',
        headers: { origin: 'https://attacker.com' },
      });
      const resDisallowed = createMockResponse();
      handler(reqDisallowed, resDisallowed, () => {});

      assert.strictEqual(resDisallowed.statusCode, 204);
      assert.strictEqual(resDisallowed.headers['access-control-allow-origin'], undefined);
      assert.strictEqual(resDisallowed.headers['vary'], undefined);
      assert.strictEqual(resDisallowed.headers['access-control-allow-methods'], 'POST, OPTIONS');

      // 4. Missing origin header
      const reqNoOrigin = createMockRequest({ method: 'OPTIONS', path: '/', headers: {} });
      const resNoOrigin = createMockResponse();
      handler(reqNoOrigin, resNoOrigin, () => {});

      assert.strictEqual(resNoOrigin.statusCode, 204);
      assert.strictEqual(resNoOrigin.headers['access-control-allow-origin'], undefined);
      assert.strictEqual(resNoOrigin.headers['vary'], undefined);

      // 5. OPTIONS on a subpath falls through — the preflight stays on the exact
      // endpoint; no phantom 204. Origin reflection still happens, same as the
      // live corsMiddleware mount.
      const reqSubpath = createMockRequest({
        method: 'OPTIONS',
        path: '/sub',
        headers: { origin: 'http://localhost:3000' },
      });
      const resSubpath = createMockResponse();
      let subpathNext = false;
      handler(reqSubpath, resSubpath, () => {
        subpathNext = true;
      });
      assert.strictEqual(subpathNext, true);
      assert.strictEqual(resSubpath.ended, false);
      assert.strictEqual(resSubpath.statusCode, undefined);
      assert.strictEqual(resSubpath.headers['access-control-allow-methods'], undefined);
      assert.strictEqual(
        resSubpath.headers['access-control-allow-origin'],
        'http://localhost:3000',
      );

      // 6. A configured list without localhost reflects no localhost origin,
      // matching the SDK Origin gate, which already 403s it on a live server.
      const strict = corsMiddleware(['app.example.com']);
      const reqStrict = createMockRequest({
        method: 'OPTIONS',
        path: '/',
        headers: { origin: 'http://localhost:3000' },
      });
      const resStrict = createMockResponse();
      strict(reqStrict, resStrict, () => {});
      assert.strictEqual(resStrict.headers['access-control-allow-origin'], undefined);
    });
  });

  describe('Host Resolution & Policy (TC-SEC-032 - TC-SEC-034)', () => {
    it('TC-SEC-032: resolveAllowedHosts derives host list from env or bind host', () => {
      // Env configuration takes precedence
      assert.deepStrictEqual(
        resolveAllowedHosts('127.0.0.1', 'mcp.example.com, internal.example.com'),
        ['mcp.example.com', 'internal.example.com'],
      );

      // Loopback host with unset/empty env defaults to localhostAllowedHostnames
      assert.deepStrictEqual(resolveAllowedHosts('127.0.0.1', undefined), [
        'localhost',
        '127.0.0.1',
        '[::1]',
      ]);
      assert.deepStrictEqual(resolveAllowedHosts('localhost', ''), [
        'localhost',
        '127.0.0.1',
        '[::1]',
      ]);
      assert.deepStrictEqual(resolveAllowedHosts('[::1]', undefined), [
        'localhost',
        '127.0.0.1',
        '[::1]',
      ]);

      // Wildcard host with unset env returns empty array
      assert.deepStrictEqual(resolveAllowedHosts('0.0.0.0', undefined), []);
      assert.deepStrictEqual(resolveAllowedHosts('::', undefined), []);

      // Concrete non-loopback host returns itself
      assert.deepStrictEqual(resolveAllowedHosts('192.168.1.100', undefined), ['192.168.1.100']);
      assert.deepStrictEqual(resolveAllowedHosts('custom.domain.net', undefined), [
        'custom.domain.net',
      ]);
    });

    it('TC-SEC-033: assertHttpHostPolicy permits loopback, concrete hosts, wildcard with allowedHosts, or unrestricted flag', () => {
      // Loopback hosts
      assert.doesNotThrow(() => assertHttpHostPolicy('127.0.0.1', [], false));
      assert.doesNotThrow(() => assertHttpHostPolicy('localhost', [], false));
      assert.doesNotThrow(() => assertHttpHostPolicy('[::1]', [], false));

      // Concrete non-loopback host
      assert.doesNotThrow(() => assertHttpHostPolicy('192.168.1.50', [], false));

      // Wildcard host with allowedHosts configured
      assert.doesNotThrow(() => assertHttpHostPolicy('0.0.0.0', ['mcp.example.com'], false));
      assert.doesNotThrow(() => assertHttpHostPolicy('::', ['mcp.example.com'], false));

      // Wildcard host with allowUnrestricted = true
      assert.doesNotThrow(() => assertHttpHostPolicy('0.0.0.0', [], true));
      assert.doesNotThrow(() => assertHttpHostPolicy('::', [], true));
    });

    it('TC-SEC-034: assertHttpHostPolicy rejects wildcard host without allowedHosts and allowUnrestricted=false', () => {
      assert.throws(
        () => assertHttpHostPolicy('0.0.0.0', [], false),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED, /Refusing to bind wildcard host '0\.0\.0\.0'/),
        '0.0.0.0 without allowedHosts should throw PERMISSION_DENIED',
      );

      assert.throws(
        () => assertHttpHostPolicy('::', [], false),
        fsErrorMatcher(ErrorCode.PERMISSION_DENIED, /Refusing to bind wildcard host '::'/),
        ':: without allowedHosts should throw PERMISSION_DENIED',
      );
    });
  });

  describe('createRateLimiter (TC-SEC-035 - TC-SEC-037)', () => {
    it('TC-SEC-035: Allows up to N requests within rate limit window', () => {
      const maxRequests = 3;
      const limiter = createRateLimiter(maxRequests);
      const req = createMockRequest({ ip: '10.0.0.1' });

      for (let i = 1; i <= maxRequests; i++) {
        const res = createMockResponse();
        let nextCalled = false;

        limiter(req, res, () => {
          nextCalled = true;
        });

        assert.strictEqual(nextCalled, true, `Request ${i} should be allowed`);
        assert.strictEqual(res.statusCode, undefined);
        assert.strictEqual(res.ended, false);
      }
    });

    it('TC-SEC-036: Returns 429 when rate limit is exceeded', () => {
      const maxRequests = 2;
      const limiter = createRateLimiter(maxRequests);
      const req = createMockRequest({ ip: '10.0.0.2' });

      // First 2 requests pass
      for (let i = 0; i < maxRequests; i++) {
        const res = createMockResponse();
        let nextCalled = false;
        limiter(req, res, () => {
          nextCalled = true;
        });
        assert.strictEqual(nextCalled, true);
      }

      // 3rd request should be blocked with 429
      const blockedRes = createMockResponse();
      let nextCalled = false;
      limiter(req, blockedRes, () => {
        nextCalled = true;
      });

      assert.strictEqual(nextCalled, false, 'next() should not be called when rate limited');
      assert.strictEqual(blockedRes.statusCode, 429, 'Status code should be 429');
      assert.strictEqual(
        blockedRes.headers['content-type'],
        'application/json; charset=utf-8',
        'Content-Type should be application/json',
      );
      assert.ok(blockedRes.headers['retry-after'], 'Retry-After header should be present');
      assert.ok(
        Number(blockedRes.headers['retry-after']) >= 1,
        'Retry-After should be at least 1 second',
      );

      assert.ok(blockedRes.body, 'Response body should be defined');
      const parsedBody = JSON.parse(blockedRes.body);
      assert.strictEqual(parsedBody.jsonrpc, '2.0');
      assert.strictEqual(parsedBody.id, null);
      assert.strictEqual(parsedBody.error.code, -32000);
      assert.strictEqual(parsedBody.error.message, 'Rate limit exceeded');
    });

    it('TC-SEC-037: Tracks rate limits independently per client IP', () => {
      const maxRequests = 1;
      const limiter = createRateLimiter(maxRequests);

      const reqA = createMockRequest({ ip: '192.168.1.10' });
      const reqB = createMockRequest({ ip: '192.168.1.20' });

      // Client A - request 1 (allowed)
      const resA1 = createMockResponse();
      let nextA1 = false;
      limiter(reqA, resA1, () => {
        nextA1 = true;
      });
      assert.strictEqual(nextA1, true);

      // Client A - request 2 (rate limited)
      const resA2 = createMockResponse();
      let nextA2 = false;
      limiter(reqA, resA2, () => {
        nextA2 = true;
      });
      assert.strictEqual(nextA2, false);
      assert.strictEqual(resA2.statusCode, 429);

      // Client B - request 1 (allowed despite Client A being rate limited)
      const resB1 = createMockResponse();
      let nextB1 = false;
      limiter(reqB, resB1, () => {
        nextB1 = true;
      });
      assert.strictEqual(nextB1, true, 'Client B should not be affected by Client A');
      assert.strictEqual(resB1.statusCode, undefined);

      // Client B - request 2 (rate limited)
      const resB2 = createMockResponse();
      let nextB2 = false;
      limiter(reqB, resB2, () => {
        nextB2 = true;
      });
      assert.strictEqual(nextB2, false);
      assert.strictEqual(resB2.statusCode, 429);
    });

    it('TC-SEC-037b: bounds tracked client buckets to maxBuckets by evicting expired then oldest IPs', (t) => {
      const now = 1_000_000;
      t.mock.method(Date, 'now', () => now);
      const limiter = createRateLimiter(1, 2);

      const hit = (ip: string): number | undefined => {
        const res = createMockResponse();
        limiter(createMockRequest({ ip }), res, () => {});
        return res.statusCode;
      };

      assert.strictEqual(hit('10.0.0.1'), undefined);
      assert.strictEqual(hit('10.0.0.2'), undefined);
      // Third distinct IP at capacity evicts the oldest (10.0.0.1)
      assert.strictEqual(hit('10.0.0.3'), undefined);
      // 10.0.0.2 is still tracked and rate-limited
      assert.strictEqual(hit('10.0.0.2'), 429);
      // 10.0.0.1 was evicted so its fresh request gets a new bucket
      assert.strictEqual(hit('10.0.0.1'), undefined);
    });

    it('TC-SEC-038: createRateLimiter exposes close() to clean up interval and state', () => {
      const limiter = createRateLimiter(10);
      assert.strictEqual(typeof limiter.close, 'function');
      limiter.close();
    });
  });

  describe('body budget', () => {
    const send = (
      mw: ReturnType<typeof createBodyBudget>,
      headers: Record<string, string>,
    ): { res: ReturnType<typeof createMockResponse>; passed: boolean } => {
      const res = createMockResponse();
      let passed = false;
      mw(createMockRequest({ headers }), res, () => {
        passed = true;
      });
      return { res, passed };
    };

    it('1. a 100-byte request calls next() and is charged to the small pool until close', () => {
      const mw = createBodyBudget(128 * MIB, 30 * MIB);
      const { res, passed } = send(mw, { 'content-length': '100' });
      assert.strictEqual(passed, true);
      assert.strictEqual(res.statusCode, undefined);
      assert.strictEqual(res.listenerCount('close'), 1, 'small requests release on close');
    });

    it('sub-MiB bodies share their own bounded pool, which large uploads cannot exhaust', () => {
      const mw = createBodyBudget(128 * MIB, 30 * MIB, 2 * MIB);
      const half = String(MIB - 1);
      // Large uploads fill the large pool; small calls still pass.
      assert.strictEqual(send(mw, { 'content-length': String(120 * MIB) }).passed, true);
      const first = send(mw, { 'content-length': half });
      assert.strictEqual(first.passed, true);
      assert.strictEqual(send(mw, { 'content-length': half }).passed, true);
      // The small pool is bounded too: a third near-1 MiB body exceeds 2 MiB.
      const third = send(mw, { 'content-length': half });
      assert.strictEqual(third.passed, false);
      assert.strictEqual(third.res.statusCode, 503);
      first.res.emit('close');
      assert.strictEqual(send(mw, { 'content-length': half }).passed, true);
    });

    it('a compressed body is charged the fallback cost, not its encoded Content-Length', () => {
      const mw = createBodyBudget(128 * MIB, 80 * MIB);
      const gz = send(mw, { 'content-length': '1000', 'content-encoding': 'gzip' });
      assert.strictEqual(gz.passed, true);
      // 80 MiB already charged: another 80 MiB does not fit in 128 MiB.
      assert.strictEqual(send(mw, { 'content-length': String(80 * MIB) }).res.statusCode, 503);
      gz.res.emit('close');
      // `identity` is not an encoding: charged by its length.
      const plain = send(mw, { 'content-length': '1000', 'content-encoding': 'identity' });
      assert.strictEqual(plain.passed, true);
      assert.strictEqual(send(mw, { 'content-length': String(80 * MIB) }).passed, true);
    });

    it('2. two requests of 80 MiB against a 128 MiB budget: the first calls next(), the second gets 503 with Retry-After', () => {
      const budget = 128 * MIB;
      const unknownCost = 30 * MIB;
      const mw = createBodyBudget(budget, unknownCost);

      const req1 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res1 = createMockResponse();
      let next1Called = false;
      mw(req1, res1, () => {
        next1Called = true;
      });
      assert.strictEqual(next1Called, true);
      assert.strictEqual(res1.statusCode, undefined);

      const req2 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res2 = createMockResponse();
      let next2Called = false;
      mw(req2, res2, () => {
        next2Called = true;
      });
      assert.strictEqual(next2Called, false);
      assert.strictEqual(res2.statusCode, 503);
      assert.strictEqual(res2.headers['retry-after'], '1');
      const body = JSON.parse(res2.body ?? '{}');
      assert.strictEqual(body.jsonrpc, '2.0');
      assert.strictEqual(body.error.code, -32000);
      assert.strictEqual(
        body.error.message,
        'Server busy: too many request bytes in flight. Retry shortly.',
      );
    });

    it('3. after the first response emits close, a third 80 MiB request calls next()', () => {
      const budget = 128 * MIB;
      const unknownCost = 30 * MIB;
      const mw = createBodyBudget(budget, unknownCost);

      const req1 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res1 = createMockResponse();
      let next1Called = false;
      mw(req1, res1, () => {
        next1Called = true;
      });
      assert.strictEqual(next1Called, true);

      const req2 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res2 = createMockResponse();
      let next2Called = false;
      mw(req2, res2, () => {
        next2Called = true;
      });
      assert.strictEqual(next2Called, false);
      assert.strictEqual(res2.statusCode, 503);

      res1.emit('close');

      const req3 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res3 = createMockResponse();
      let next3Called = false;
      mw(req3, res3, () => {
        next3Called = true;
      });
      assert.strictEqual(next3Called, true);
      assert.strictEqual(res3.statusCode, undefined);
    });

    it('4. a request with no Content-Length is charged the fallback cost passed to the factory', () => {
      const budget = 128 * MIB;
      const unknownCost = 80 * MIB;
      const mw = createBodyBudget(budget, unknownCost);

      const req1 = createMockRequest({ headers: {} });
      const res1 = createMockResponse();
      let next1Called = false;
      mw(req1, res1, () => {
        next1Called = true;
      });
      assert.strictEqual(next1Called, true);

      const req2 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res2 = createMockResponse();
      let next2Called = false;
      mw(req2, res2, () => {
        next2Called = true;
      });
      assert.strictEqual(next2Called, false);
      assert.strictEqual(res2.statusCode, 503);
    });

    it('5. close emitted twice releases once (a later request is still bounded)', () => {
      const budget = 128 * MIB;
      const unknownCost = 30 * MIB;
      const mw = createBodyBudget(budget, unknownCost);

      const req1 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res1 = createMockResponse();
      let next1Called = false;
      mw(req1, res1, () => {
        next1Called = true;
      });
      assert.strictEqual(next1Called, true);

      res1.emit('close');
      res1.emit('close');

      const req2 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res2 = createMockResponse();
      let next2Called = false;
      mw(req2, res2, () => {
        next2Called = true;
      });
      assert.strictEqual(next2Called, true);

      const req3 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res3 = createMockResponse();
      let next3Called = false;
      mw(req3, res3, () => {
        next3Called = true;
      });
      assert.strictEqual(next3Called, false);
      assert.strictEqual(res3.statusCode, 503);
    });

    it('a request with invalid Content-Length is charged the fallback cost', () => {
      const budget = 128 * MIB;
      const unknownCost = 80 * MIB;
      const mw = createBodyBudget(budget, unknownCost);

      const req1 = createMockRequest({ headers: { 'content-length': 'invalid-content-length' } });
      const res1 = createMockResponse();
      let next1Called = false;
      mw(req1, res1, () => {
        next1Called = true;
      });
      assert.strictEqual(next1Called, true);

      const req2 = createMockRequest({ headers: { 'content-length': String(80 * MIB) } });
      const res2 = createMockResponse();
      let next2Called = false;
      mw(req2, res2, () => {
        next2Called = true;
      });
      assert.strictEqual(next2Called, false);
      assert.strictEqual(res2.statusCode, 503);
    });

    it('a body larger than the whole budget gets 413 from the parser, not a 503 retry loop', async () => {
      const app = express();
      app.post(
        '/test',
        createBodyBudget(4 * MIB, 2 * MIB),
        express.json({ limit: `${String(2 * MIB)}b` }),
        (_req, res) => {
          res.json({ ok: true });
        },
      );
      app.use(
        (err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
          res.status(err.status ?? 500).json({ error: err.message });
        },
      );
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        const res = await fetch(`http://127.0.0.1:${String(port)}/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: 'x'.repeat(5 * MIB),
        });
        assert.strictEqual(res.status, 413);
        await res.text();
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });

    it('res.once("close") fires and releases budget when parseJson refuses with 413', async () => {
      // Proves STOP condition does not occur: a 413 from express.json releases budget.
      const app = express();
      const budget = createBodyBudget(10 * MIB, 5 * MIB);
      const parseJson = express.json({ limit: `${String(2 * MIB)}b` });
      app.post('/test', budget, parseJson, (_req, res) => {
        res.json({ ok: true });
      });
      app.use(
        (err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
          res.status(err.status ?? 500).json({ error: err.message });
        },
      );

      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const port = (server.address() as AddressInfo).port;

      try {
        // 1. Send 3 MiB body (exceeds 2 MiB limit -> 413).
        const body3MiB = 'x'.repeat(3 * MIB);
        const res1 = await fetch(`http://127.0.0.1:${String(port)}/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body3MiB,
        });
        assert.strictEqual(res1.status, 413);
        await res1.text();

        // 2. If 3 MiB leaked, an 8 MiB request would fail (3 + 8 = 11 > 10 MiB budget -> 503).
        // Since 'close' fired and released the 3 MiB, 8 MiB is within 10 MiB budget.
        const req2 = createMockRequest({ headers: { 'content-length': String(8 * MIB) } });
        const res2 = createMockResponse();
        let next2Called = false;
        budget(req2, res2, () => {
          next2Called = true;
        });
        assert.strictEqual(next2Called, true, 'budget must be released after 413 response');
        assert.strictEqual(res2.statusCode, undefined);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });
  });

  describe('Utility functions (isLoopbackHttpHost, splitCsvList, resolveTrustProxySetting)', () => {
    it('protectedResourceUrl drops a fragment from FS_PUBLIC_URL (RFC 8707 §2)', () => {
      const url = protectedResourceUrl(
        createMockRequest(),
        true,
        'https://mcp.example.com/mcp#section',
      );
      assert.strictEqual(url?.href, 'https://mcp.example.com/mcp');
    });

    it('formatHttpHost brackets bare IPv6 and leaves the rest alone', () => {
      assert.strictEqual(formatHttpHost('::1'), '[::1]');
      assert.strictEqual(formatHttpHost('::'), '[::]');
      assert.strictEqual(formatHttpHost('[::1]'), '[::1]');
      assert.strictEqual(formatHttpHost('127.0.0.1'), '127.0.0.1');
      assert.strictEqual(formatHttpHost('localhost'), 'localhost');
    });

    it('isLoopbackHttpHost identifies loopback hosts correctly', () => {
      assert.strictEqual(isLoopbackHttpHost('127.0.0.1'), true);
      assert.strictEqual(isLoopbackHttpHost('localhost'), true);
      assert.strictEqual(isLoopbackHttpHost('[::1]'), true);
      assert.strictEqual(isLoopbackHttpHost('::1'), true);
      assert.strictEqual(isLoopbackHttpHost('  LOCALHOST  '), true);
      assert.strictEqual(isLoopbackHttpHost('0.0.0.0'), false);
      assert.strictEqual(isLoopbackHttpHost('::'), false);
      assert.strictEqual(isLoopbackHttpHost('192.168.1.1'), false);
    });

    it('splitCsvList trims and filters empty items', () => {
      assert.deepStrictEqual(splitCsvList('host1, host2, host3'), ['host1', 'host2', 'host3']);
      assert.deepStrictEqual(splitCsvList('host1, , host2'), ['host1', 'host2']);
      assert.deepStrictEqual(splitCsvList(''), []);
      assert.deepStrictEqual(splitCsvList(undefined), []);
      assert.deepStrictEqual(splitCsvList(' , '), []);
    });

    it('resolveTrustProxySetting passes proxy addresses and rejects hop counts', () => {
      assert.strictEqual(resolveTrustProxySetting('loopback'), 'loopback');
      assert.strictEqual(resolveTrustProxySetting('10.0.0.0/8'), '10.0.0.0/8');
      assert.strictEqual(resolveTrustProxySetting('::1'), '::1');
      assert.strictEqual(resolveTrustProxySetting(' loopback, 10.0.0.5 '), 'loopback, 10.0.0.5');
      assert.strictEqual(resolveTrustProxySetting(''), undefined);
      assert.strictEqual(resolveTrustProxySetting('   '), undefined);
      assert.strictEqual(resolveTrustProxySetting(undefined), undefined);
      for (const bad of ['0', '1', '2', ' 1 ', 'Infinity', '-Infinity', 'true', 'TRUE', 'false']) {
        assert.throws(
          () => resolveTrustProxySetting(bad),
          fsErrorMatcher(ErrorCode.INVALID_INPUT, /no longer accepts a hop count/),
          bad,
        );
      }
    });
  });
});

describe('keyless bind rate limiting', () => {
  // The spec's "rate limit tool invocations" MUST is not scoped to
  // authenticated binds. A keyless bind is loopback-only, so its cap is looser
  // than the authenticated 120/min — but it exists.
  it('TC-SEC-036b: a keyless server still mounts the rate limiter', async () => {
    await withEnv({ FS_RATE_LIMIT_RPM: '2' }, async () => {
      const dir = await createTestRoot();
      const httpServer = await startHttpServer(0, { cliAllowedDirs: [dir] }, {});
      const port = (httpServer.address() as AddressInfo).port;
      const post = async (): Promise<number> => {
        const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        await res.text();
        return res.status;
      };
      try {
        await post();
        await post();
        assert.strictEqual(await post(), 429, 'the third request must be rate limited');
      } finally {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        await cleanupTestRoot(dir);
      }
    });
  });

  const KEYLESS_WARNING =
    '[warning] [HTTP] No API key set: any local user or process can call this server and approve its own access grants. Set FS_API_KEY, and use --root-boundary to limit grants.';

  it('warns once at startup when HTTP runs without an API key', async (t) => {
    const dir = await createTestRoot();
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const httpServer = await startHttpServer(0, { cliAllowedDirs: [dir] }, {});
    try {
      assert.strictEqual(lines.filter((line) => line === KEYLESS_WARNING).length, 1);
    } finally {
      await httpServer[Symbol.asyncDispose]();
      await cleanupTestRoot(dir);
    }
  });

  it('does not warn about a missing key when one is set', async (t) => {
    const dir = await createTestRoot();
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const httpServer = await startHttpServer(
      0,
      { cliAllowedDirs: [dir] },
      { apiKey: 'example-test-key-0123456789' },
    );
    try {
      assert.ok(!lines.some((line) => line.includes('No API key set')));
      assert.ok(!lines.some((line) => line.includes('no root boundary')));
    } finally {
      await httpServer[Symbol.asyncDispose]();
      await cleanupTestRoot(dir);
    }
  });

  it('warns once at startup on a non-loopback host with no root boundary', async (t) => {
    await withEnv({ FS_ROOT_BOUNDARY: undefined, FS_ALLOWED_HOSTS: '0.0.0.0' }, async () => {
      const dir = await createTestRoot();
      const lines: string[] = [];
      t.mock.method(console, 'error', (...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
      const httpServer = await startHttpServer(
        0,
        { cliAllowedDirs: [dir] },
        { apiKey: TEST_API_KEY, httpHost: '0.0.0.0' },
      );
      try {
        assert.strictEqual(lines.filter((line) => line.includes('no root boundary')).length, 1);
      } finally {
        await httpServer[Symbol.asyncDispose]();
        await cleanupTestRoot(dir);
      }
    });
  });

  it('does not warn on a non-loopback host when a root boundary is set', async (t) => {
    const dir = await createTestRoot();
    await withEnv({ FS_ROOT_BOUNDARY: dir, FS_ALLOWED_HOSTS: '0.0.0.0' }, async () => {
      const lines: string[] = [];
      t.mock.method(console, 'error', (...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
      const httpServer = await startHttpServer(
        0,
        { cliAllowedDirs: [dir] },
        { apiKey: TEST_API_KEY, httpHost: '0.0.0.0' },
      );
      try {
        assert.ok(!lines.some((line) => line.includes('no root boundary')));
      } finally {
        await httpServer[Symbol.asyncDispose]();
        await cleanupTestRoot(dir);
      }
    });
  });
});

describe('CORS reflection agrees with the SDK Origin gate', () => {
  it('TC-SEC-031b: with FS_ALLOWED_ORIGINS set, localhost is refused and the listed origin reflected', async () => {
    await withEnv({ FS_ALLOWED_ORIGINS: 'app.example.com' }, async () => {
      const dir = await createTestRoot();
      const httpServer = await startHttpServer(0, { cliAllowedDirs: [dir] }, {});
      const port = (httpServer.address() as AddressInfo).port;
      const preflight = async (
        origin: string,
      ): Promise<{ status: number; allow: string | null }> => {
        const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
          method: 'OPTIONS',
          headers: { origin },
        });
        await res.text();
        return { status: res.status, allow: res.headers.get('access-control-allow-origin') };
      };
      try {
        const local = await preflight('http://localhost:5173');
        assert.strictEqual(local.status, 403, 'the SDK gate refuses an unlisted localhost origin');
        assert.strictEqual(local.allow, null);

        const listed = await preflight('https://app.example.com');
        assert.strictEqual(listed.status, 204);
        assert.strictEqual(listed.allow, 'https://app.example.com');
      } finally {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        await cleanupTestRoot(dir);
      }
    });
  });
});

// The suites above call the policy functions directly, so deleting a check
// from resolveEndpointPolicy / createEndpointApp still passed them. Every test here
// boots (or refuses to boot) the real server, so each deleted refusal fails
// one of these.
describe('real-server startup and bearer-challenge refusals', () => {
  /** A port that is free right now (probe binds 127.0.0.1:0, then closes). */
  function reserveFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probe = createProbeServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
  }

  /** Fails the test if anything accepts a connection on `port`. */
  function assertNothingListening(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('error', (error: NodeJS.ErrnoException) => {
        socket.destroy();
        assert.strictEqual(
          error.code,
          'ECONNREFUSED',
          'expected no listener on the port the refused bind named',
        );
        resolve();
      });
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error(`something is listening on port ${String(port)}`));
      });
    });
  }

  async function closeServer(httpServer: Server): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  it('refuses a non-loopback bind without an API key, and nothing listens afterwards', async () => {
    await withEnv({ FS_API_KEY: undefined }, async () => {
      const dir = await createTestRoot();
      // A documentation-range address (RFC 5737): never a local interface, so a
      // deleted refusal cannot succeed into a real bind either.
      const port = await reserveFreePort();
      try {
        await assert.rejects(
          startHttpServer(port, { cliAllowedDirs: [dir] }, { httpHost: '192.0.2.1' }),
          fsErrorMatcher(ErrorCode.PERMISSION_DENIED, /non-loopback host/),
        );
        await assertNothingListening(port);
      } finally {
        await cleanupTestRoot(dir);
      }
    });
  });

  it('refuses a wildcard bind with an API key when FS_ALLOWED_HOSTS is unset and FS_ALLOW_UNRESTRICTED_HOSTS is off', async () => {
    await withEnv(
      { FS_ALLOWED_HOSTS: undefined, FS_ALLOW_UNRESTRICTED_HOSTS: undefined },
      async () => {
        const dir = await createTestRoot();
        try {
          await assert.rejects(
            startHttpServer(
              0,
              { cliAllowedDirs: [dir] },
              { apiKey: TEST_API_KEY, httpHost: '0.0.0.0' },
            ),
            fsErrorMatcher(ErrorCode.PERMISSION_DENIED, /wildcard host/),
          );
        } finally {
          await cleanupTestRoot(dir);
        }
      },
    );
  });

  it('on a keyless loopback bind with an all-blank FS_ALLOWED_ORIGINS, a foreign Origin gets 403', async () => {
    await withEnv({ FS_ALLOWED_ORIGINS: ' , ' }, async () => {
      const dir = await createTestRoot();
      const httpServer = await startHttpServer(0, { cliAllowedDirs: [dir] }, {});
      const port = (httpServer.address() as AddressInfo).port;
      try {
        const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        await res.text();
        assert.strictEqual(
          res.status,
          403,
          'the localhost Origin gate must refuse a foreign origin',
        );
      } finally {
        await closeServer(httpServer);
        await cleanupTestRoot(dir);
      }
    });
  });

  it('with no Host validator mounted, the 401 challenge has no resource_metadata parameter', async () => {
    await withEnv(
      {
        FS_ALLOWED_HOSTS: undefined,
        FS_ALLOW_UNRESTRICTED_HOSTS: '1',
        FS_PUBLIC_URL: undefined,
      },
      async () => {
        const dir = await createTestRoot();
        const httpServer = await startHttpServer(
          0,
          { cliAllowedDirs: [dir] },
          { apiKey: TEST_API_KEY, httpHost: '0.0.0.0' },
        );
        const port = (httpServer.address() as AddressInfo).port;
        try {
          const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          });
          await res.text();
          assert.strictEqual(res.status, 401);
          const challenge = res.headers.get('www-authenticate') ?? '';
          assert.ok(challenge.startsWith('Bearer'), `challenge: ${challenge}`);
          assert.ok(!challenge.includes('resource_metadata'), `challenge: ${challenge}`);
        } finally {
          await closeServer(httpServer);
          await cleanupTestRoot(dir);
        }
      },
    );
  });

  it('with a Host validator mounted, the 401 challenge names the metadata URL and that URL serves the document', async () => {
    await withEnv({ FS_PUBLIC_URL: undefined }, async () => {
      const dir = await createTestRoot();
      const httpServer = await startHttpServer(
        0,
        { cliAllowedDirs: [dir] },
        { apiKey: TEST_API_KEY },
      );
      const port = (httpServer.address() as AddressInfo).port;
      try {
        const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        await res.text();
        assert.strictEqual(res.status, 401);
        const expectedMetadataUrl = `http://127.0.0.1:${String(port)}/.well-known/oauth-protected-resource/mcp`;
        const challenge = res.headers.get('www-authenticate') ?? '';
        assert.ok(
          challenge.includes(`resource_metadata="${expectedMetadataUrl}"`),
          `challenge must name the metadata URL: ${challenge}`,
        );
        const metadata = await fetch(expectedMetadataUrl);
        assert.strictEqual(metadata.status, 200);
        const doc = (await metadata.json()) as {
          resource: string;
          bearer_methods_supported: string[];
        };
        assert.strictEqual(doc.resource, `http://127.0.0.1:${String(port)}/mcp`);
        assert.deepStrictEqual(doc.bearer_methods_supported, ['header']);
      } finally {
        await closeServer(httpServer);
        await cleanupTestRoot(dir);
      }
    });
  });
});

describe('resolveEndpointPolicy', () => {
  // Every endpoint variable cleared, then `vars` on top.
  const endpointEnv = <T>(vars: Record<string, string>, fn: () => T) =>
    withEnv(
      {
        FS_ALLOWED_ORIGINS: undefined,
        FS_PUBLIC_URL: undefined,
        FS_RATE_LIMIT_RPM: undefined,
        FS_ALLOWED_HOSTS: undefined,
        FS_ALLOW_UNRESTRICTED_HOSTS: undefined,
        FS_TRUST_PROXY: undefined,
        ...vars,
      },
      fn,
    );

  it('defaults the rate limit to 120 with a key and 6000 without', async () => {
    await endpointEnv({}, () => {
      assert.equal(resolveEndpointPolicy({ apiKey: 'k'.repeat(16) }).rateLimitRpm, 120);
      assert.equal(resolveEndpointPolicy({}).rateLimitRpm, 6000);
    });
  });

  it('a loopback bind takes the localhost hostnames and defaults to 127.0.0.1', async () => {
    await endpointEnv({}, () => {
      const policy = resolveEndpointPolicy({});
      assert.equal(policy.httpHost, '127.0.0.1');
      assert.ok(policy.allowedHosts.includes('localhost'));
    });
  });

  it('refuses a wildcard bind without FS_ALLOWED_HOSTS', async () => {
    await endpointEnv({}, () => {
      assert.throws(
        () => resolveEndpointPolicy({ httpHost: '0.0.0.0', apiKey: 'k'.repeat(16) }),
        /FS_ALLOWED_HOSTS/,
      );
    });
  });

  it('refuses a non-loopback bind without a key before reading FS_TRUST_PROXY', async () => {
    await endpointEnv({ FS_TRUST_PROXY: '1' }, () => {
      assert.throws(() => resolveEndpointPolicy({ httpHost: '10.0.0.5' }), /without an API key/);
    });
  });

  it('refuses a hop-count FS_TRUST_PROXY', async () => {
    await endpointEnv({ FS_TRUST_PROXY: '1' }, () => {
      assert.throws(() => resolveEndpointPolicy({}), /no longer accepts a hop count/);
    });
  });

  it('reads FS_ALLOWED_ORIGINS and FS_PUBLIC_URL', async () => {
    await endpointEnv(
      { FS_ALLOWED_ORIGINS: 'https://app.example', FS_PUBLIC_URL: 'https://mcp.example/mcp' },
      () => {
        const policy = resolveEndpointPolicy({});
        assert.deepEqual(
          policy.allowedOriginHostnames,
          computeAllowedOriginHostnames('https://app.example'),
        );
        assert.equal(policy.publicUrl, 'https://mcp.example/mcp');
      },
    );
  });
});
