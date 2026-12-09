# Architecture review 2026-12-09: Edits module and group Watcher lease

Two deepening candidates from the 2026-12-09 architecture review, settled in
the grilling that followed. They ship as two independent PRs. Neither
needs an ADR, because both are easy to reverse.

## Candidate 1: deepen edit's matching into `src/core/edits.ts`

`src/tools/edit.ts` holds a second matching engine of about 400 lines: the
Flexible match walk, the exact `findFrom`, ambiguity counting, line-start
indent absorption and `reindentNewText`. About 20 fix commits touch it. Tests
import `flexMatches` and `findFrom` past the tool's interface, and the
re-indent cases each write a file to disk.

1. The interface is the whole `applyEdits(content, view, edits,
ignoreWhitespace, signal)`, which returns the applied-edits result. It is
   not a per-edit locator.
2. It lives in a new module, `src/core/edits.ts`, with `findEditMatches`, the
   flex walk, `findFrom`, `reindentNewText` and `ambiguousEditError`.
   `src/tools/edit.ts` keeps only the tool wiring: schema, `editOnce`, the
   summary and the diff.
3. The `flexMatches` and `findFrom` unit tests are rewritten to go through
   `applyEdits`. The differential check against the old regex uses a sentinel
   `newText`. Neither function is exported any more.
4. The re-indent cases at `__tests__/edit.test.ts:405-565` become string tests
   on `viewText(content)`. Two existing cases stay end to end through `EDIT`:
   the Mark case at 658 and the CRLF case at 669.
5. `GLOSSARY.md` gains **Flexible match**. Done in the review.

## Candidate 2: give WatcherRegistry a group Watcher lease

`prepareListenWatchers` in `src/transport/shared.ts` fills a `leases[]` array
the caller passes in, then empties it. HTTP and stdio each write their own
loop to release the leases once. The cap check reads `hasWatcher` and `size()`
from the registry.

6. `registry.acquireAll(pathGuard, uris, notify)` returns `{ ready, dispose }`
   synchronously, the same shape as one Watcher lease. A caller can dispose it
   before `ready` settles, and disposal runs exactly once.
7. It acquires leases one at a time and stops at the first failure, as today.
8. Admission keeps today's conservative check up front, which counts new
   URIs, and moves it inside the registry. The per-path `capped` result stays
   exact. Alias URIs near the cap may be over-rejected; that is accepted.
9. `ready` resolves to a structured result, with no protocol wording.
   `prepareListenWatchers` is deleted. `shared.ts` keeps the protocol message,
   and its text does not change.
10. `size()` stays as a read-only count. `hasWatcher` stays for
    `src/resources.ts:323`.
11. Batch-listen behaviour is tested on `acquireAll` in
    `__tests__/watcher-registry.test.ts`, using the fake watch. The
    `prepareListenWatchers` case in `__tests__/subscriptions-listen.test.ts`
    moves there.
12. `GLOSSARY.md` **Watcher lease** gains the group sentence. Done in the
    review.
