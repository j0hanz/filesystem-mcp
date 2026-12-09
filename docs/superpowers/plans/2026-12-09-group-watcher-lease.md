# Group Watcher lease implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** WatcherRegistry acquires a listen's Watcher leases as one group, all or none and ended together, so the transports stop passing an array in and writing their own release loops.

**Architecture:** `createWatcherRegistry` gains `acquireAll`, which returns a `WatcherGroup` synchronously. The group runs the cap check up front, acquires leases one at a time, stops at the first failure, and disposes everything it took exactly once. `prepareListenWatchers` is deleted. HTTP and stdio hold one `WatcherGroup` each, and `shared.ts` turns a failed group into the protocol message it sends today.

**Tech Stack:** TypeScript 7 (native), Node built-in test runner, MCP TypeScript SDK v2.

**Spec:** `docs/superpowers/specs/2026-12-09-edits-and-group-lease.md` (Candidate 2, decisions 6-12)

## Global Constraints

- Every refusal text stays byte-for-byte the same. The over-cap text is `subscriptions/listen asks for ${requested} new URIs, but only ${available} watcher slots remain (cap ${MAX_WATCHERS}). Shorten the resourceSubscriptions list.`, and a lease failure is `watcherFailureMessage(uri, failure)`. `__tests__/stdio.test.ts:666` and `__tests__/http-server.test.ts:429` pin the over-cap text.
- The registry never names a protocol method or a request field.
- `size()` and `hasWatcher` stay on the registry interface.
- The `__tests__/contract.test.ts.snapshot` must not change.
- Ship on its own branch and PR, separate from the Edits module plan.

## Review Focus

- An HTTP client that closes the response while validation is pending must leak no watcher. The `close` listener is attached in the same synchronous run as `acquireAll`. Task 1's pending-dispose test pins this at the registry.
- A stdio cancel that arrives mid-acquisition must leak no watcher. The existing cancel matrix at `__tests__/stdio.test.ts:996` must stay green, unchanged.
- A registry destroyed while a group is pending: `ready` resolves to `lease-failed` with failure reason `cancelled`. It gets a new test in Task 1.
- An empty URI list: `ready` resolves to `{ ok: true }` and creates nothing. It gets a new test in Task 1.
- Two alias URIs for one file near the cap are over-rejected by the URI pre-check. This is accepted (spec decision 8) and gets no test.

---

### Task 1: `WatcherRegistry.acquireAll`

**Files:**

- Modify: `src/core/watcher-registry.ts` (types near `:32-46`, new method beside `acquire` at `:353`)
- Test: `__tests__/watcher-registry.test.ts`; `__tests__/subscriptions-listen.test.ts:64-90` (case moves out)

**Interfaces:**

- Produces, in `src/core/watcher-registry.ts`:

  ```ts
  export type WatcherGroupResult =
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason: 'over-cap';
        readonly requested: number;
        readonly available: number;
      }
    | {
        readonly ok: false;
        readonly reason: 'lease-failed';
        readonly uri: string;
        readonly failure: Exclude<WatcherAttachResult, { ok: true }>;
      };

  /** A listen's Watcher leases held as one: all or none, ended together, exactly once. */
  export interface WatcherGroup {
    readonly ready: Promise<WatcherGroupResult>;
    dispose(): void;
  }

  // on the registry object:
  acquireAll(pathGuard: PathGuard, uris: readonly string[], notify: (uri: string) => void): WatcherGroup;
  ```

  Rules:

  - `requested` is the count of `uris` without a live watcher (`!hasWatcher(uri)`), and `available` is `MAX_WATCHERS - byPath.size`. When `requested > available`, the check runs synchronously and creates no lease.
  - The first `acquire` runs synchronously inside `acquireAll`. Later leases are acquired only after the previous `ready` settles ok, and never after `dispose`.
  - On the first failure, every lease taken is disposed. `dispose()` disposes every lease taken; a second call does nothing. The update comment on `acquire` at `:344-351` now names `acquireAll` in place of `prepareListenWatchers`.

- [ ] **Step 1: Write the failing tests**

  Add `describe('acquireAll', ...)` to `__tests__/watcher-registry.test.ts`, using `fakeWatch`, `fakeGuard` and real temp files as the existing tests do:

  ```ts
  it('acquireAll refuses an over-cap group before creating any watcher', async () => {
    // uris: MAX_WATCHERS + 1 distinct buildFileResourceUri(join(dir, `n${i}.txt`)) (files need not exist)
    assert.deepStrictEqual(await group.ready, {
      ok: false,
      reason: 'over-cap',
      requested: MAX_WATCHERS + 1,
      available: MAX_WATCHERS,
    });
    assert.strictEqual(watchers.length, 0);
    assert.strictEqual(registry.size(), 0);
  });

  it('acquireAll settles ok once every URI attaches', async () => {
    // two real files
    assert.deepStrictEqual(await group.ready, { ok: true });
    assert.strictEqual(registry.size(), 2);
  });

  it('acquireAll with no URIs settles ok and creates nothing', async () => {
    assert.deepStrictEqual(
      await registry.acquireAll(
        fakeGuard(() => true),
        [],
        () => {},
      ).ready,
      {
        ok: true,
      },
    );
    assert.strictEqual(watchers.length, 0);
  });

  it('acquireAll stops at the first failing URI and ends every lease it took', async () => {
    // uris: [good, 'http://example.invalid/x', good2]
    assert.deepStrictEqual(await group.ready, {
      ok: false,
      reason: 'lease-failed',
      uri: 'http://example.invalid/x',
      failure: { ok: false, reason: 'bad-uri' },
    });
    assert.strictEqual(watchers.length, 1); // good2 never attached
    assert.strictEqual(watchers[0]?.closed, true);
    assert.strictEqual(registry.size(), 0);
  });

  it('disposing a pending group cancels acquisition', async () => {
    // moved from subscriptions-listen.test.ts:65: guard whose validateExistingPath awaits a withResolvers promise
    group.dispose();
    validation.resolve(filePath);
    const result = await group.ready;
    assert.ok(
      !result.ok && result.reason === 'lease-failed' && result.failure.reason === 'cancelled',
    );
    assert.strictEqual(registry.size(), 0);
  });

  it('destroying the registry fails a pending group as cancelled', async () => {
    // same pending guard; registry.destroy() before validation resolves
    // ready -> lease-failed, failure.reason 'cancelled'
  });

  it('disposing a settled group ends its leases once and leaves other leases untouched', async () => {
    // one file; an independent registry.acquire on the same uri with its own notify; group of [uri] with notify counter
    group.dispose();
    group.dispose();
    watchers[0]?.fire(basename(filePath));
    // after the debounce: the group notify count is 0, the independent lease heard 1, registry.size() === 1
  });
  ```

  Delete the `describe('prepareListenWatchers')` block from `__tests__/subscriptions-listen.test.ts` and its now-unused imports.

- [ ] **Step 2: Run the tests to verify they fail**

  Run: `npm test -- __tests__/watcher-registry.test.ts`
  Expected: FAIL, with `registry.acquireAll is not a function`. Type-check also fails.

- [ ] **Step 3: Implement `acquireAll` in `src/core/watcher-registry.ts`**

  Follow the signature and rules in the Interfaces block. Use `Promise.withResolvers<WatcherGroupResult>()` for `ready`, with a local `taken: WatcherLease[]` and a `disposed` flag, the same exactly-once pattern `LeaseRecord` uses.

- [ ] **Step 4: Run the tests to verify they pass**

  Run: `npm test -- __tests__/watcher-registry.test.ts __tests__/subscriptions-listen.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/core/watcher-registry.ts __tests__/watcher-registry.test.ts __tests__/subscriptions-listen.test.ts
  git commit -m "feat(watchers): acquire a listen's leases as one group"
  ```

### Task 2: Transports hold one WatcherGroup; delete `prepareListenWatchers`

**Files:**

- Modify: `src/transport/shared.ts:74-131`, `src/transport/http.ts:220-260`, `src/transport/stdio.ts:24-33` (`StdioListenState`), `:228-233` (`releaseListen`), `:363` (cancel path), `:378-401` (gated listen)
- Test: existing wire tests only; update the comments that name `prepareListenWatchers` at `__tests__/subscriptions-listen.test.ts:199` and `__tests__/http-shared-guard.test.ts:73`

**Interfaces:**

- Consumes: `WatcherGroup`, `WatcherGroupResult`, `registry.acquireAll` from Task 1.
- Produces, in `src/transport/shared.ts`: `export function listenFailureMessage(result: Exclude<WatcherGroupResult, { ok: true }>): string`, which returns the two texts in Global Constraints. It replaces `prepareListenWatchers` and `ListenPreparation`, which are deleted.

- [ ] **Step 1: Switch HTTP**

  In `src/transport/http.ts`, replace `leases`, `released` and `release` with `const group = sharedRegistry.acquireAll(sharedPathGuard, requestedUris, resourceUpdateSink)` followed at once by `res.once('close', () => { group.dispose(); })`, with no `await` between them. Then `const prepared = await group.ready`. On failure, send `listenFailureMessage(prepared)` exactly as the old message was sent. The already-closed check and the `catch` call `group.dispose()`. Keep the existing comments, reworded to name the group.

- [ ] **Step 2: Switch stdio**

  In `src/transport/stdio.ts`, `StdioListenState.leases` becomes `group: WatcherGroup | undefined`, initialised to `undefined`. `releaseListen` and the cancel path at `:363` call `state.group?.dispose()`. In the gated chain, after `await ensurePathGuard()`, set `state.group = registry.acquireAll(pathGuard, subscriptionUris, sink)` and await its `ready`. On failure, send `listenFailureMessage(result)`. Leave every cancelled or delivered check and its order unchanged.

- [ ] **Step 3: Run the wire tests**

  Run: `npm test -- __tests__/stdio.test.ts __tests__/http-server.test.ts __tests__/subscriptions-listen.test.ts __tests__/http-shared-guard.test.ts __tests__/resources-subscribe.test.ts`
  Expected: PASS, with no test edited except the two comments.

- [ ] **Step 4: Full check, graph, commit, PR**

  Run: `npm run check`
  Expected: exit 0, and knip reports nothing unused in `shared.ts`.
  Run: `graphify update .`

  ```bash
  git add src/transport/shared.ts src/transport/http.ts src/transport/stdio.ts __tests__/subscriptions-listen.test.ts __tests__/http-shared-guard.test.ts graphify-out
  git commit -m "refactor(transport): hold one WatcherGroup per listen"
  ```

  Open the PR with the spec's Candidate 2 as its context.
