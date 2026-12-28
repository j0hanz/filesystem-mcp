# ADR-019: Name-based mutations run anchored to their validated directory

**Status**: accepted, 2026-11-15
**Deciders**: j0hanz, in the upstream parity review

## Context

Path validation returns a string, and the mutation resolves that string again (`src/core/path.ts:337-348`). Between the two, a writable parent can be swapped for a link that points outside the roots. `#assertParentStillWritable` narrows that window, but the temp-file write and the rename still walk the path from the top, so a swap after the check carries both outside.

Reads already close this gap with `lstatPinned` in [`src/core/pinned.ts`](../../src/core/pinned.ts): it enters the directory with `chdir`, reads `getcwd` back, and acts on the base name. The kernel reports the directory it actually entered, not the string it was given.

## Decision

- **On POSIX, on the main thread (`CAN_PIN`), a name-based mutation runs anchored.** `inPinnedDirectory(directory, action)` enters the validated directory, confirms where the kernel put it, runs `action` on base names, and restores the previous working directory (or the root, when that one is gone). A directory that resolves elsewhere is refused with `ACCESS_DENIED`.
- **Scope.** The whole-file write commit: the temp file create and the rename are anchored; the write, sync, owner and mode go through the descriptor the anchored open returned (this ADR). Recursive `mkdir` and single-entry delete follow, then move. Plain `mkdir` stays path-based; `rm` falls back to the path-based delete when lstat finds no entry.
- **Every anchored section is synchronous.** The working directory is process-wide, so no other request may run while it is borrowed. No `await` inside an anchor.
- **An injected raw rename keeps the path-based route**, so tests that inject one still see the call.

## Residuals

- **Windows and worker threads keep the re-validation check.** On Windows the working directory is a string and proves nothing; `process.chdir` throws in a worker.
- **Recursive directory delete and copy stay path-based.** A synchronous tree walk would block the event loop for the whole tree.

## Consequences

- A parent swapped between validation and the write commit makes the write fail with `ACCESS_DENIED`, and nothing lands outside the roots.
- The anchored write blocks the event loop only for the open and the rename. The bytes and the flush run async through the descriptor, so a slow disk or hung mount does not stall other requests.
- `__tests__/pinned.test.ts` covers the anchor; `__tests__/swap-after-validation.test.ts` covers the swapped commit and defines the `swapBeforeChdir` seam later tasks reuse.

## Addendum: A move takes one rename where it can

The anchored move took three renames: to a staging name in the source directory, to a second one in the destination directory, then to the final name. A process killed between them left the entry under `.mcp-<hex>.moving`, and a retry answered `NOT_FOUND` ([#324](https://github.com/j0hanz/filesystem-mcp/issues/324)). `renamePinned` now picks a route:

- **One directory.** One anchor covers both names, so the move is one rename. On macOS this includes a respelling (case or Unicode form).
- **Two directories on Linux with procfs.** The source directory is opened as `.` inside its own anchor. The rename then runs inside the destination's anchor and names the source as `/proc/self/fd/<n>/<name>`. The descriptor follows a directory that moves, so its path is read back just before the rename.
- **Everything else is staged as before**: two directories on macOS or without procfs, and a respelling on Linux, where a folding filesystem may treat a direct rename as a no-op.

When the descriptor rename fails, nothing has moved, and the staged route runs and decides the outcome. That keeps the error codes, and it keeps a check the cross-device copy relies on. Linux reports `EXDEV` before it checks whether the entry can leave its directory, so copying on that error alone would overwrite the destination and then fail to remove the source.

A crash can still strand an entry on the staged route. Every cross-device move passes through it, and so does a move between directories that is about to fail, because the failed descriptor rename falls back to it. Staging names now start with the entry's own name (`b.txt.<hex>.moving`), so `list` shows the leftover and its name says what it is. A name that would pass 143 bytes, the eCryptfs limit, becomes `.mcp.<hex>.moving` instead. A deny pattern that matches only dotfiles, such as `.*`, no longer covers a leftover.

Rejected:

- **Naming leftovers in the `NOT_FOUND` error.** The entry stays stranded, and the old names did not say which move they came from.
- **Restoring leftovers at startup.** Another server's move in progress looks the same as a leftover.

## Addendum: Internalize platform fallback in `core/pinned.ts`

`core/pinned.ts` now owns the `CAN_PIN` capability check and unpinned `node:fs/promises` fallbacks behind its public boundary, rather than leaking capability checks (`CAN_PIN`, `inPinnedDirectory`, `isSameDirectory`, `isMkdirStep`, `isSecondLink`) into `GuardedFileSystem`. It exports only the six anchored operations (`lstatPinned`, `mkdirPinned`, `renamePinned`, `rmPinned`, `rmdirPinned`, `writeStagedPinned`) plus `keepOwner` and their option types, so `GuardedFileSystem` makes a single call per filesystem operation without platform branches.
