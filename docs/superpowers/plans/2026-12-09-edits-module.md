# Edits module implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move edit's matching engine out of `src/tools/edit.ts` into a deep module, `src/core/edits.ts`, whose one interface is `applyEdits`, and test it on strings.

**Architecture:** Lines 135-647 of `src/tools/edit.ts` move without behaviour change into `src/core/edits.ts`. That covers match types, the Flexible match walk, `findFrom`, `findEditMatches`, `reindentNewText`, `ambiguousEditError` and `applyEdits`. Only `applyEdits` and its input and result types are exported. The tool keeps its schema, `editOnce`, the diff and the summary. Tests that imported `flexMatches` and `findFrom` assert through `applyEdits` instead.

**Tech Stack:** TypeScript 7 (native), Node built-in test runner, zod v4.

**Spec:** `docs/superpowers/specs/2026-12-09-edits-and-group-lease.md` (Candidate 1, decisions 1-5)

## Global Constraints

- Move code and comments verbatim, and change no behaviour. Every existing `EDIT` test passes unchanged except the ones this plan rewrites.
- `src/core/edits.ts` must not import from `src/tools/`. A core module never depends on a tool.
- No new exports beyond those named in the Interfaces blocks. `npm run check:static` runs knip, which fails on unused exports.
- The `__tests__/contract.test.ts.snapshot` must not change.
- Ship on its own branch and PR, separate from the group Watcher lease plan.

## Review Focus

- A CRLF file under a Flexible match must keep its endings. The existing e2e test `__tests__/edit.test.ts:669` stays untouched.
- A file with a Mark under a Flexible match keeps the mark out of the indentation. The existing e2e test at `:658` stays untouched.
- A miss on exact text whose flexible retry matches twice must stay unapplied and report `ambiguousFlex: [2]`. It gets a new string test in Task 1.
- A cancel or a deadline during a long walk must still end promptly. The `edit whitespace walk stays responsive` tests at `:1196-1390` stay untouched and go through `EDIT`.
- An `oldText` with an unpaired surrogate is refused. The existing test at `:641` stays untouched.

---

### Task 1: `src/core/edits.ts` with `applyEdits` as its interface

**Files:**

- Create: `src/core/edits.ts`
- Modify: `src/tools/edit.ts:135-647` (move out), `src/tools/edit.ts:140-151` (`EditResult`), imports
- Test: `__tests__/edit.test.ts:11` (import), `:1061-1100` (oracle types), `:1163-1194` (`flexMatches` describe), `:1392-1412` (`findFrom equals indexOf`)

**Interfaces:**

- Produces, in `src/core/edits.ts`:

  ```ts
  export interface EditSpec {
    readonly oldText: string;
    readonly newText: string;
  }
  export interface AppliedEdits {
    content: string;
    appliedEdits: number;
    unmatchedEdits: string[];
    whitespaceMatches: number;
    firstUnmatched?: { oldText: string; content: string };
    /** Match counts of unmatched edits whose whitespace-tolerant retry hit more than once. */
    ambiguousFlex?: number[];
  }
  export async function applyEdits(
    content: string,
    view: TextView,
    edits: readonly EditSpec[],
    ignoreWhitespace: boolean,
    signal: AbortSignal | undefined,
  ): Promise<AppliedEdits>;
  ```

  It throws `FsError` with `ErrorCode.INVALID_INPUT` when an edit is ambiguous or its `oldText` is not well formed, as today.

- In `src/tools/edit.ts`, `EditResult` becomes `interface EditResult extends AppliedEdits { linesAdded?: number; linesRemoved?: number; diff?: string }`.

- [ ] **Step 1: Rewrite the four matcher tests through `applyEdits`**

  In `__tests__/edit.test.ts`, import `applyEdits` from `../src/core/edits.ts` and `viewText` from `../src/core/text-view.ts`. Drop `findFrom`, `FlexMatch` and `flexMatches` from the import on line 11. Declare `type FlexMatch = { start: number; length: number }` locally for `oracle`. Rename the `describe('flexMatches')` block to `describe('applyEdits matching')`. It holds these tests; each builds `const view = viewText(content)` and passes `view.text`:

  ```ts
  const SENTINEL = '\u0001';

  it('a Flexible match treats every UTF-16 unit as the whitespace class says', async () => {
    // for code 0..0xffff, content `a${unit}b`, horizontal as before:
    const r = await applyEdits(
      view.text,
      view,
      [{ oldText: 'a b', newText: 'X' }],
      true,
      undefined,
    );
    assert.strictEqual(r.appliedEdits, horizontal ? 1 : 0, `U+${code.toString(16)}`);
  });

  it('a Flexible match agrees with the old flexible pattern on generated cases', async () => {
    // generatedCases(3000), only from === 0; skip a case when viewText(content).text !== content
    // or oldText starts with U+FEFF (the Mark rule changes those).
    // m = oracle(text, oldText, 0)
    // m empty -> r.unmatchedEdits.length === 1
    // overlap = m.length === 1 ? oracle(text, oldText, <just past the first non-whitespace
    //   code point of m[0]>) : []
    // m.length > 1 || overlap.length > 0 -> assert.rejects with code INVALID_INPUT
    // else: r.appliedEdits === 1, r.content.includes(SENTINEL),
    //   r.content.endsWith(text.slice(m[0].start + m[0].length)),
    //   r.content.startsWith(text.slice(0, m[0].start).replace(/[ \t]*$/u, ''))
  });

  it('a Flexible match applies a 5,000-line oldText', async () => {
    // body as before; edits [{ oldText: body.replaceAll('    ', '  '), newText: 'X' }], ignoreWhitespace true
    assert.strictEqual(r.appliedEdits, 1);
  });

  it('an exact match agrees with indexOf', async () => {
    // the old findFrom cases without `from`, newText SENTINEL, ignoreWhitespace false:
    // first = text.indexOf(literal); second = first === -1 ? -1 : text.indexOf(literal, first + <code point length at first>)
    // first === -1 -> r.unmatchedEdits.length === 1
    // second !== -1 -> assert.rejects with code INVALID_INPUT
    // else r.content === text.slice(0, first) + SENTINEL + text.slice(first + literal.length)
  });

  it('a miss whose Flexible retry hits twice stays unapplied', async () => {
    // content 'a  b\na\tb\n', edits [{ oldText: 'a b', newText: 'x' }], ignoreWhitespace false
    assert.deepStrictEqual(r.unmatchedEdits, ['a b']);
    assert.deepStrictEqual(r.ambiguousFlex, [2]);
    assert.strictEqual(r.content, 'a  b\na\tb\n');
  });
  ```

  Delete the old `findFrom equals indexOf` test at `:1392`. The `take` helper remains only if `oracle` still uses it.

- [ ] **Step 2: Run the tests to verify they fail**

  Run: `npm test -- __tests__/edit.test.ts`
  Expected: FAIL, because `src/core/edits.ts` cannot be resolved.

- [ ] **Step 3: Create `src/core/edits.ts` by moving the engine**

  Move `TextRange`, `MAX_REPORTED_MATCH_LINES`, `EditMatches`, the Flexible match block from its header comment through `flexWalk`, then `findEditMatches`, `afterCodePoint`, `indentOf`, `reindentNewText`, `ambiguousEditError` and `applyEdits`. Keep every comment. Delete `flexMatches`, which had no caller but the tests. `findFrom` and `FlexMatch` lose `export`. Type `edits` as `readonly EditSpec[]` and return `AppliedEdits`. Imports needed: `createYielder` from `./matcher.ts`, `ErrorCode` and `FsError` from `./errors.ts`, and `type TextView` from `./text-view.ts`. In `src/tools/edit.ts`, import `applyEdits` and `type AppliedEdits` and drop imports that are now unused. `MAX_OLD_TEXT_CHARS` stays in the tool, because the schema owns it.

- [ ] **Step 4: Run the tests to verify they pass**

  Run: `npm test -- __tests__/edit.test.ts`
  Expected: PASS, all tests.

- [ ] **Step 5: Run the static checks**

  Run: `npm run check:static`
  Expected: exit 0. knip reports no unused export in `src/core/edits.ts` or `src/tools/edit.ts`.

- [ ] **Step 6: Commit**

  ```bash
  git add src/core/edits.ts src/tools/edit.ts __tests__/edit.test.ts
  git commit -m "refactor(edit): move the matching engine into src/core/edits.ts"
  ```

### Task 2: Re-indent cases as string tests

**Files:**

- Test: `__tests__/edit.test.ts:405-565`

**Interfaces:**

- Consumes: `applyEdits`, `EditSpec` from Task 1; `viewText` from `src/core/text-view.ts`.

- [ ] **Step 1: Convert the eight re-indent tests to strings**

  Add the test helper `async function applyOn(disk: string, edits: EditSpec[], ignoreWhitespace = true): Promise<string>`. It builds `viewText(disk)`, runs `applyEdits` over `view.text`, and returns `view.restore(result.content)`. Rewrite the eight tests from `with ignoreWhitespace re-indents newText to the matched lines` (`:405`) through `... keeps a first line shallower than oldText at the file indent` (`:549`). Keep each name, its input text and its expected text. Each asserts `assert.strictEqual(await applyOn(source, edits, ignoreWhitespace), expected)` instead of writing a file and reading it back. A test that checked `isError` on a successful edit drops that check. Leave the 2000-line deadline test at `:567`, which goes through `EDIT`, unchanged, and leave the Mark (`:658`) and CRLF (`:669`) end-to-end tests unchanged too.

- [ ] **Step 2: Run the tests to verify they pass**

  Run: `npm test -- __tests__/edit.test.ts`
  Expected: PASS. If a converted case fails, the old disk test passed through something `applyOn` skips. Report it; do not edit `src/core/edits.ts` to fit.

- [ ] **Step 3: Full check, graph, commit, PR**

  Run: `npm run check`
  Expected: exit 0.
  Run: `graphify update .`

  ```bash
  git add __tests__/edit.test.ts graphify-out
  git commit -m "test(edit): assert re-indent on strings through applyEdits"
  ```

  Open the PR with the spec's Candidate 1 as its context.
