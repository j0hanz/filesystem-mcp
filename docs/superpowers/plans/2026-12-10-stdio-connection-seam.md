# Stdio Connection Seam Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the stdio Listen gate behind the SDK `Transport` seam so its rules are tested in-process instead of through a child process.

**Architecture:** The body of `startServer` in `src/transport/stdio.ts` moves into a module-level `serveStdioConnection(options, wire)`. `startServer` becomes the stdio adapter: it builds the real `StdioServerTransport` (a private subclass that unrefs stdin on close) and hands it over. Tests hand over one end of `InMemoryTransport.createLinkedPair()` instead, which is the second adapter that justifies the seam.

**Tech Stack:** TypeScript on Node 26 (`.ts` run directly), `@modelcontextprotocol/server` `serveStdio`, `@modelcontextprotocol/client` `InMemoryTransport` and `Client`, `node:test`.

**Spec:** Decisions 1–3 and 10 of the architecture review grilling, 2026-12-10:

1. Move the `startServer` body into a module-level `serveStdioConnection(options, wire)`. `startServer` becomes the stdio adapter and owns `process.stdin.unref`. The public `./transport` signature stays unchanged.
2. Move the gate tests to a fake Transport: the envelope bounds (3), the lease lifecycle and cancellation cases (STDIO-006 to 013, 018, 019, 015/016 parameterized) and STDIO-003/004/005. These stay as subprocess tests: 001, 002, 017, the CLI flags, 014, H5, legacy client and 012.
3. **Listen gate** joins `GLOSSARY.md`. The edit is already in the working tree and ships with this branch.
4. This work lands on its own branch, `refactor/stdio-connection-seam`, before the HTTP branch.

Spike result (2026-12-10): `serveStdio` over `InMemoryTransport.createLinkedPair()` serves the modern era to both a `Client` with `versionNegotiation: { mode: 'auto' }` and raw `server/discover`. It also installs `onmessage` synchronously, so the assert at `stdio.ts:303-308` holds.

## Global Constraints

- No behaviour change on the wire. Every test that stays in `__tests__/stdio.test.ts` passes unchanged.
- `src/transport.ts` keeps exporting exactly `startServer` and `startHttpServer`. `serveStdioConnection` is exported from `src/transport/stdio.ts` only.
- `__tests__/contract.test.ts.snapshot` does not change.
- Never hand-edit versions in `package.json`, `server.json`, `mcpb/manifest.json`, `.codex-plugin/plugin.json` or `.cursor-plugin/plugin.json`.
- `npm run check` passes at the end of every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- After code changes, run `graphify update .`.

## Review Focus

- A request that reuses an open listen's ID gets `InvalidRequest` naming the ID, and the listen keeps delivering. No test covers this today. Task 2 adds one.
- A cancelled listen's ID is free again: a later `tools/list` under that ID is answered normally. Task 2.
- A `notifications/cancelled` for an unknown request ID passes through, and the connection stays usable. Task 2.
- A listen naming zero resources passes straight through and takes no watcher, so a one-URI listen at cap 1 still succeeds afterwards. Task 2.
- Closing the handle twice does not throw. Task 1.

---

### Task 1: Extract `serveStdioConnection` and the in-memory harness

**Files:**

- Modify: `src/transport/stdio.ts:154-434`
- Modify: `__tests__/helpers.ts`, after `createRawStdioServer` (line 558)
- Create: `__tests__/watcher-cap-one.ts`
- Create: `__tests__/stdio-gate.test.ts`
- Commit with them: `GLOSSARY.md` (already edited)

**Interfaces:**

- Produces:
  - `serveStdioConnection(options: ServerOptions, wire: Transport): StdioServerHandle` in `src/transport/stdio.ts`, where `Transport` is a type import from `@modelcontextprotocol/server`.
  - `createMemoryStdioServer(allowedDir: string): Promise<{ send(m: JSONRPCMessage): Promise<void>; sendMany(ms: readonly JSONRPCMessage[]): Promise<void>; nextMessage(): Promise<JSONRPCMessage>; close(): Promise<void> }>` in `__tests__/helpers.ts`. It has the same shape as `createRawStdioServer` minus `child`.
  - `createMemoryStdioClient(allowedDir: string): Promise<{ client: Client; close(): Promise<void> }>` in `__tests__/helpers.ts`. It has the same shape as `createStdioClient`.
  - `__tests__/watcher-cap-one.ts`: a side-effect module that sets `process.env['FS_MAX_WATCHERS'] = '1'`. `MAX_WATCHERS` is read at module load (`watcher-registry.ts:14`), so this must be the first import of any test file that needs cap 1. Node's default test isolation runs each file in its own process.

- [ ] **Step 1: Branch**

```bash
git checkout -b refactor/stdio-connection-seam
```

- [ ] **Step 2: Write the failing test** in `__tests__/stdio-gate.test.ts`

The first import is `import './watcher-cap-one.ts';`, kept first. Then add `describe('stdio Listen gate (in-memory transport)')` with these tests:

```ts
it('serves a modern discover over an in-memory transport', async () => {
  const harness = await createMemoryStdioServer(tmpDir);
  try {
    const response = await discoverModern(harness); // copy the helper from stdio.test.ts:43-53
    assert.ok('result' in response);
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
    assert.deepStrictEqual(tools.map((t) => t.name).sort(), [...ALL_REGISTERED_TOOL_NAMES].sort());
  } finally {
    await close();
  }
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `node --test __tests__/stdio-gate.test.ts`
Expected: FAIL. `createMemoryStdioServer` is not exported from `./helpers.ts`.

- [ ] **Step 4: Implement `serveStdioConnection` and the adapter**

- Move lines 155–433 of `startServer` into `serveStdioConnection(options, wire)`. Two changes: it uses the `wire` parameter instead of constructing one, and `cleanupConnection` no longer touches `process.stdin`. Keep the synchronous-`onmessage` assert and every comment.
- Add the private class `UnrefStdinOnClose extends StdioServerTransport`. Its `close()` runs `await super.close()` in a `try`, then calls `process.stdin.unref()` in a `finally`, inside the existing `try/catch` for `fs.ReadStream`. Move the comment from `stdio.ts:249-257` with it.
  - Why it is safe: the SDK closes through `this.close()` on a ReadBuffer overflow (`stdio.mjs:52`), so the override runs on that path, after `onclose` has run the cleanup.
- `startServer(options, _config)` builds `new UnrefStdinOnClose(process.stdin, process.stdout, { maxBufferSize: getMaxInboundMessageBytes() })` and returns `serveStdioConnection(options, wire)`. Keep its JSDoc. Move the paragraph on the transport seam to `serveStdioConnection`.
- Rename comment wording from "watcher gate" to "Listen gate" wherever it means the GLOSSARY term. Do not change the error-message strings.

- [ ] **Step 5: Implement the two helpers** in `__tests__/helpers.ts`

- `createMemoryStdioServer`:
  - `InMemoryTransport.createLinkedPair()`, then `serveStdioConnection({ cliAllowedDirs: [allowedDir] }, serverSide)`.
  - Set the client end's `onmessage` to the same queue/waiter pair `createRawStdioServer` uses, then `await clientSide.start()`.
  - `sendMany` starts every `clientSide.send` before awaiting any, so the messages arrive in one turn, as one stdin chunk would.
  - `close` awaits `handle.close()` and `clientSide.close()`.
- `createMemoryStdioClient`: the same pair, plus a `Client({ name: 'stdio-test-harness', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } })` connected to `clientSide`.

- [ ] **Step 6: Run the new and the old tests**

Run: `node --test __tests__/stdio-gate.test.ts __tests__/stdio.test.ts`
Expected: PASS, with 3 new tests and 28 unchanged.

- [ ] **Step 7: Full check, graph and commit**

```bash
npm run check
graphify update .
git add src/transport/stdio.ts __tests__/helpers.ts __tests__/watcher-cap-one.ts __tests__/stdio-gate.test.ts GLOSSARY.md
git commit -m "refactor(stdio): serve a connection over any Transport"
```

---

### Task 2: Move the Listen gate tests in-process and pin the untested rules

**Files:**

- Modify: `__tests__/stdio.test.ts` (delete the moved cases)
- Modify: `__tests__/stdio-gate.test.ts`

**Interfaces:**

- Consumes: `createMemoryStdioServer`, `createMemoryStdioClient` and `watcher-cap-one.ts` from Task 1.

- [ ] **Step 1: Write the four Review Focus tests** in `__tests__/stdio-gate.test.ts`

They use the listen request shape of STDIO-013 (`stdio.test.ts:967-979`) and the `within` helper copied from `stdio.test.ts:35-41`. Add a local `nextWithId(harness, id)` that skips messages until one carries `id`. The SDK may answer or close a listen's stream in between, so never assume the very next message.

- `refuses a request reusing an open listen ID and keeps the listen live`:
  - Open a listen with `id: 'L1'` on one file URI and await `notifications/subscriptions/acknowledged`.
  - Send `{ id: 'L1', method: 'tools/list', params: { _meta: MODERN_META } }`.
  - Assert the reply has `id === 'L1'`, `error.code === ProtocolErrorCode.InvalidRequest` and `error.message` matching `/Request ID "L1" is in use by an open subscriptions\/listen/`.
  - Then `writeFile` the file and assert `notifications/resources/updated` for that URI arrives `within(…, 750)`.
- `a cancelled listen frees its ID for a later request`:
  - Open a listen `'L2'`, then send `notifications/cancelled` with `requestId: 'L2'`.
  - Send `tools/list` with `id: 'L2'`.
  - Read `L2` messages with `nextWithId` until one has `'result' in reply` with `Array.isArray(reply.result.tools)`. Bound it with `within(…, 2000)`.
  - Assert no `L2` message is an `InvalidRequest` naming "in use". The listen's own close reply, if the SDK sends one, may come first.
- `a cancel naming an unknown request passes through`:
  - Send `notifications/cancelled` with `requestId: 'nope'`, then `tools/list` with `id: 't1'`.
  - Assert `nextWithId(harness, 't1')` is a result.
- `a listen naming no resources takes no watcher`:
  - Send a listen with `resourceSubscriptions: []` (`id: 'empty'`), then a one-URI listen (`id: 'one'`) under cap 1.
  - Assert that, before any message with `id: 'one'`, a `notifications/subscriptions/acknowledged` arrives for it, and that it is not refused with `InvalidParams`.

- [ ] **Step 2: Run them against the current gate**

Run: `node --test --test-name-pattern="reusing|frees its ID|unknown request|no resources" __tests__/stdio-gate.test.ts`
Expected: PASS. They pin existing behaviour. If one fails, stop and report it: that is a gate bug, not a test bug.

- [ ] **Step 3: Move the gate cases**

Cut these cases from `__tests__/stdio.test.ts` into `__tests__/stdio-gate.test.ts`, keeping their names, IDs and assertions:

- the `Stdio request ID envelope bounds` describe (3 cases)
- STDIO-003, 004 and 005
- from `Stdio subscription lease lifecycle`: STDIO-006, 007, 008, 009, 010 (including its parameterized loop at :873), 011, 013, 018 and 019
- the STDIO-015/016 loop (:991-1108)

Then:

- Swap `createRawStdioServer(dir, env)` for `createMemoryStdioServer(dir)`, and `createStdioClient(dir, env)` for `createMemoryStdioClient(dir)`.
- Cases that passed `FS_MAX_WATCHERS: '1'` get it from `watcher-cap-one.ts` instead.
- Cases that passed `FS_ROOT_BOUNDARY: root` set `process.env['FS_ROOT_BOUNDARY'] = root` before creating the harness and delete it in `finally`. It is a lazy Setting (ADR-017), so it applies per case.
- A moved case that needs more than one watcher stays in `stdio.test.ts`. Name it in the commit body.

These stay in `stdio.test.ts`: STDIO-001, 002, 012, 017, the legacy-client case, the 3 CLI-flag cases, STDIO-014 and the H5 describe.

- [ ] **Step 4: Run both files**

Run: `node --test __tests__/stdio-gate.test.ts __tests__/stdio.test.ts`
Expected: PASS. Between them the two files hold all 28 original cases plus 7 new ones.

- [ ] **Step 5: Coverage, check, graph and commit**

```bash
npm run test:coverage
npm run check
graphify update .
git add __tests__/stdio.test.ts __tests__/stdio-gate.test.ts
git commit -m "test(stdio): drive the Listen gate over an in-memory transport"
```

Expected: `test:coverage` passes its floors. `src/transport/stdio.ts` now shows in-process line coverage that the subprocess tests never counted.
