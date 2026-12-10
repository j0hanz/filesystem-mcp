# HTTP Endpoint Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `src/transport/http-policy.ts` the one owner of the HTTP endpoint's startup choices and of the order its checks run in, with that order tested on its own.

**Architecture:** `resolveEndpointPolicy(config)` reads the six endpoint `FS_*` variables once, runs the bind checks and logs the startup warnings. It returns a plain `EndpointPolicy`. `createEndpointApp(policy, mcpRoute)` mounts Host, Origin, CORS, rate limit, metadata, health, auth, body budget, JSON parse, content-type and the 405/error handlers in today's order, and mounts `mcpRoute` last. `src/transport/http.ts` keeps the runtime state, the SDK handler, the Listen gate inside `mcpRoute`, and the server lifecycle.

**Tech Stack:** TypeScript on Node 26, express 5, `@modelcontextprotocol/express` gates, `node:test`.

**Spec:** Decisions 4–10 of the architecture review grilling, 2026-12-10:

4. One `resolveEndpointPolicy(config)` in `http-policy.ts` reads the 6 env-only endpoint variables once. The binding and host checks move with it, and it returns a plain policy object.
5. It takes the `RuntimeConfig` that `cli.ts` builds. Host and API key stay with `cli.ts`.
6. `createEndpointApp(policy, mcpRoute)` returns the app plus a rate-limiter close (no more `app.locals`). New app-level tests pin the order. The pure helpers keep their 51 tests.
7. The Listen gate stays in `http.ts` inside `mcpRoute`, mounted last. `http-policy.ts` gets no registry or guard.
8. `--print-config` does not change.
9. Amend ADR-017: endpoint startup choices are settled by the HTTP endpoint resolver and are not Settings.
10. This lands on its own branch, `refactor/http-endpoint-policy`, after the stdio branch.

## Global Constraints

- No behaviour change. Every test in `__tests__/http-server.test.ts`, `http-transport.test.ts`, `http-shared-guard.test.ts` and `http-policy.test.ts` passes unchanged.
- Status codes, bodies, headers and log lines stay byte-identical, including the three `Logger.warn` texts now at `http.ts:131-133` and `:277-283`.
- The bind checks still throw before any runtime state exists, as today at `http.ts:275-292`.
- `cli.ts` and the `--print-config` output do not change.
- `__tests__/contract.test.ts.snapshot` does not change.
- Never hand-edit versions in `package.json`, `server.json`, `mcpb/manifest.json`, `.codex-plugin/plugin.json` or `.cursor-plugin/plugin.json`.
- `npm run check` passes at the end of every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- After code changes, run `graphify update .`.

## Review Focus

- A request with a foreign Host is refused with 403 and does not use up a rate-limit slot. Task 2.
- A request with a foreign Origin is refused with 403 and does not use up a rate-limit slot. Task 2.
- An unauthenticated request with a valid JSON body never reaches `mcpRoute`. Task 2.
- With `FS_RATE_LIMIT_RPM` unset, the limit is 120 with an API key and 6000 without. Task 1.
- Calling the app's `close()` twice does not throw, because `teardown` can run from both the listen error and `close`. Task 2.

---

### Task 1: `resolveEndpointPolicy`

**Files:**

- Modify: `src/transport/http-policy.ts` (new section after `assertHttpHostPolicy`, line 206; update the file's header comment, which no longer "reads no env")
- Modify: `src/transport/http.ts:268-292` and `:96-109`, `:130-134`, `:140`
- Test: `__tests__/http-policy.test.ts` (new `describe('resolveEndpointPolicy')`)
- Modify: `docs/adr/017-config-owns-flagged-settings.md` (append amendment)

**Interfaces:**

- Produces, in `src/transport/http-policy.ts`:

```ts
export interface EndpointPolicy {
  readonly httpHost: string; // config.httpHost ?? '127.0.0.1'
  readonly apiKey: string | undefined;
  readonly allowedHosts: readonly string[]; // empty = no Host validation
  readonly allowedOriginHostnames: readonly string[];
  readonly publicUrl: string | undefined; // FS_PUBLIC_URL
  readonly rateLimitRpm: number; // FS_RATE_LIMIT_RPM, default 120 keyed / 6000 keyless, 1..100000
  readonly trustProxy: string | undefined; // FS_TRUST_PROXY via resolveTrustProxySetting
}
export function resolveEndpointPolicy(config: RuntimeConfig): EndpointPolicy;
```

It throws the same `FsError`s as `assertHttpBindingPolicy`, `assertHttpHostPolicy` and `resolveTrustProxySetting` today, in that order. It also logs the three startup warnings in their current conditions. The "no Host validation" warning moves from `setupExpressApp` to here.

- [ ] **Step 1: Branch from main after the stdio branch merges**

```bash
git checkout main && git pull && git checkout -b refactor/http-endpoint-policy
```

- [ ] **Step 2: Write the failing tests** in `__tests__/http-policy.test.ts`

Each test saves and restores the six variables (`FS_ALLOWED_ORIGINS`, `FS_PUBLIC_URL`, `FS_RATE_LIMIT_RPM`, `FS_ALLOWED_HOSTS`, `FS_ALLOW_UNRESTRICTED_HOSTS`, `FS_TRUST_PROXY`). The tests:

```ts
it('defaults the rate limit to 120 with a key and 6000 without', () => {
  assert.equal(resolveEndpointPolicy({ apiKey: 'k'.repeat(16) }).rateLimitRpm, 120);
  assert.equal(resolveEndpointPolicy({}).rateLimitRpm, 6000);
});
it('a loopback bind takes the localhost hostnames and defaults to 127.0.0.1', () => {
  const p = resolveEndpointPolicy({});
  assert.equal(p.httpHost, '127.0.0.1');
  assert.ok(p.allowedHosts.includes('localhost'));
});
it('refuses a wildcard bind without FS_ALLOWED_HOSTS', () => {
  assert.throws(
    () => resolveEndpointPolicy({ httpHost: '0.0.0.0', apiKey: 'k'.repeat(16) }),
    /FS_ALLOWED_HOSTS/,
  );
});
it('refuses a non-loopback bind without a key before reading FS_TRUST_PROXY', () => {
  process.env['FS_TRUST_PROXY'] = '1';
  assert.throws(() => resolveEndpointPolicy({ httpHost: '10.0.0.5' }), /without an API key/);
});
it('refuses a hop-count FS_TRUST_PROXY', () => {
  process.env['FS_TRUST_PROXY'] = '1';
  assert.throws(() => resolveEndpointPolicy({}), /no longer accepts a hop count/);
});
it('reads FS_ALLOWED_ORIGINS and FS_PUBLIC_URL', () => {
  process.env['FS_ALLOWED_ORIGINS'] = 'https://app.example';
  process.env['FS_PUBLIC_URL'] = 'https://mcp.example/mcp';
  const p = resolveEndpointPolicy({});
  assert.deepEqual(p.allowedOriginHostnames, computeAllowedOriginHostnames('https://app.example'));
  assert.equal(p.publicUrl, 'https://mcp.example/mcp');
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `node --test --test-name-pattern="resolveEndpointPolicy|rate limit to 120|wildcard bind|hop-count|non-loopback bind|FS_ALLOWED_ORIGINS and" __tests__/http-policy.test.ts`
Expected: FAIL. `resolveEndpointPolicy` is not exported.

- [ ] **Step 4: Implement `resolveEndpointPolicy`**

Build it from the existing helpers, plus `parseEnvInt`, `parseTrueEnvFlag` and `getRootBoundary` from `../core/config.ts`.

In `http.ts`, `startHttpServer` calls it first and passes `policy` where it passed `httpHost`, `apiKey`, `allowedHosts` and `trustProxy`. `setupExpressApp` reads `policy.allowedOriginHostnames`, `policy.publicUrl` and `policy.rateLimitRpm` instead of `process.env`. After this, `http.ts` contains no `process.env`.

- [ ] **Step 5: Append the ADR-017 amendment**

Append to `docs/adr/017-config-owns-flagged-settings.md`:

```markdown
## Amendment (2026-12-10): endpoint startup choices are not Settings

`FS_ALLOWED_ORIGINS`, `FS_PUBLIC_URL`, `FS_RATE_LIMIT_RPM`, `FS_ALLOWED_HOSTS`,
`FS_ALLOW_UNRESTRICTED_HOSTS` and `FS_TRUST_PROXY` have no flag and are settled
once when the HTTP endpoint starts, so they are not Settings (see `GLOSSARY.md`).
`resolveEndpointPolicy` in `src/transport/http-policy.ts` reads them, once, with
the bind checks that depend on them. They do not move into `config.ts`, whose
reads are lazy by design.
```

- [ ] **Step 6: Run the HTTP tests**

Run: `node --test __tests__/http-policy.test.ts __tests__/http-server.test.ts __tests__/http-transport.test.ts __tests__/http-shared-guard.test.ts`
Expected: PASS.

- [ ] **Step 7: Check, graph and commit**

```bash
npm run check
graphify update .
git add src/transport/http-policy.ts src/transport/http.ts __tests__/http-policy.test.ts docs/adr/017-config-owns-flagged-settings.md
git commit -m "refactor(http): resolve the endpoint policy once"
```

---

### Task 2: `createEndpointApp` owns the order of the checks

**Files:**

- Modify: `src/transport/http-policy.ts`. Move `errorHandlerMiddleware` (`http.ts:60-94`) here as a private function, plus the app assembly.
- Modify: `src/transport/http.ts:96-266` (delete `setupExpressApp`), `:349-358` and `:374-376`
- Create: `__tests__/http-endpoint-app.test.ts`

**Interfaces:**

- Consumes: `EndpointPolicy` and `resolveEndpointPolicy` from Task 1.
- Produces, in `src/transport/http-policy.ts`:

```ts
export type McpRoute = (req: Request, res: Response, parsedBody: unknown) => Promise<void>;
export interface EndpointApp {
  readonly app: Express;
  /** Stops the rate limiter's sweep. Idempotent. */
  close(): void;
}
export function createEndpointApp(policy: EndpointPolicy, mcpRoute: McpRoute): EndpointApp;
```

`createEndpointApp` mounts everything `setupExpressApp` mounts, in the same order. Inside `POST /mcp` it keeps the 415 content-type and 400 undefined-body answers (`http.ts:195-209`) and then calls `mcpRoute(req, res, parsedBody)`. A rejection from `mcpRoute` goes to `next`. In `http.ts`, `mcpRoute` is the Listen gate body (`http.ts:214-249`) closed over `state.pathGuard`, `state.watcherRegistry`, `modernHandler.notify` and `modernNodeHandler`. `teardown` calls `endpoint.close()` instead of reading `app.locals`.

- [ ] **Step 1: Write the failing tests** in `__tests__/http-endpoint-app.test.ts`

To serve a test app, start `createServer(endpoint.app).listen(0, '127.0.0.1')` and send each request with `node:http` `request`, the way the helper at `__tests__/http-server.test.ts:30-50` does. `fetch` cannot set a foreign `Host`. Close the server and call `endpoint.close()` in `after`. The base policy is a literal:

```ts
const base: EndpointPolicy = {
  httpHost: '127.0.0.1',
  apiKey: 'k'.repeat(16),
  allowedHosts: ['127.0.0.1'],
  allowedOriginHostnames: [],
  publicUrl: undefined,
  rateLimitRpm: 1,
  trustProxy: undefined,
};
```

The stub `mcpRoute` counts its calls and answers `res.status(200).json({ jsonrpc: '2.0', id: 1, result: {} })`. A valid request is `POST /mcp` with `Authorization: Bearer ${base.apiKey}`, `Content-Type: application/json` and body `{"jsonrpc":"2.0","id":1,"method":"ping"}`. Tests:

- `a foreign Host is refused before the rate limiter counts it`: send with `Host: evil.example` and assert 403. Then a valid request: 200. Then another valid one: 429.
- `a foreign Origin is refused before the rate limiter counts it`: send with `Origin: https://evil.example` and assert 403. Then a valid request: 200.
- `an unauthenticated JSON request never reaches the route`: with `rateLimitRpm: 100`, send without `Authorization`. Assert 401 and the stub's call count is 0.
- `the rate limiter runs before auth`: with `rateLimitRpm: 1`, send a valid request (200), then one with a wrong bearer. Assert 429, not 401.
- `a non-JSON content type is answered 415 after auth`: send a valid bearer with `Content-Type: text/plain`. Assert 415 and the call count is 0.
- `close is idempotent`: `endpoint.close(); assert.doesNotThrow(() => endpoint.close());`

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test __tests__/http-endpoint-app.test.ts`
Expected: FAIL. `createEndpointApp` is not exported.

- [ ] **Step 3: Implement `createEndpointApp`, and shrink `http.ts` to state, handler, `mcpRoute` and lifecycle**

Move the code. Keep every comment with the code it explains. `RateLimiterMiddleware.close` may already be idempotent. If it is not, guard it with a `closed` flag inside `EndpointApp.close`.

- [ ] **Step 4: Run the new and existing HTTP tests**

Run: `node --test __tests__/http-endpoint-app.test.ts __tests__/http-policy.test.ts __tests__/http-server.test.ts __tests__/http-transport.test.ts __tests__/http-shared-guard.test.ts`
Expected: PASS.

- [ ] **Step 5: Check, graph and commit**

```bash
npm run check
graphify update .
git add src/transport/http-policy.ts src/transport/http.ts __tests__/http-endpoint-app.test.ts
git commit -m "refactor(http): the endpoint policy builds the app"
```
