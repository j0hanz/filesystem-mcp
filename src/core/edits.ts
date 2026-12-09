import { ErrorCode, FsError } from './errors.ts';
import { createYielder } from './matcher.ts';
import type { TextView } from './text-view.ts';

/** One replacement a caller asks for: `oldText` must name one place. */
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

interface TextRange {
  startIndex: number;
  length: number;
}

const MAX_REPORTED_MATCH_LINES = 5;

interface EditMatches {
  /** The first match; undefined when oldText matches nothing. */
  first: TextRange | undefined;
  count: number;
  /** UTF-16 start offsets of the first {@link MAX_REPORTED_MATCH_LINES} matches. */
  starts: number[];
  truncated: boolean;
}

// Whitespace-flexible matching for ignoreWhitespace, without a regex. One RE2
// pattern built from the whole oldText outgrew re2-wasm's fixed heap at a few
// thousand lines, and the file itself shares that heap (issue #157); V8's
// backtracking engine overflows its stack on the same pattern. oldText is
// literal tokens with no whitespace in them, separated by whitespace gaps, and
// every gap is followed by a literal or the end, so a greedy walk from each
// candidate start is exact and never backtracks.

interface FlexMatch {
  /** UTF-16 offset into the full content. */
  start: number;
  /** UTF-16 length; always > 0, since oldText holds at least one non-whitespace character. */
  length: number;
}

/**
 * A whitespace run of oldText. `horizontal` stays on one line; `required`
 * keeps two word characters apart. `lines` contains a newline: between two
 * pieces of text it stays flexible (`count` undefined) — at least one
 * newline, as many as the file has. At either edge of oldText it matches
 * exactly `count` newlines: a flexible edge would swallow the blank lines
 * around the match and, at the trailing edge, the next line's indentation,
 * all of which newText then replaces. Each newline may carry horizontal
 * whitespace before it, which covers the `\r` of a CRLF file and a blank
 * line with stray spaces. `tail` takes the horizontal whitespace after the
 * last newline; a trailing edge takes none unless the caller wrote
 * indentation there.
 */
type Gap =
  | { kind: 'horizontal'; required: boolean }
  | { kind: 'lines'; count: number | undefined; tail: boolean };

interface FlexSpec {
  lead: Gap | undefined;
  /** Non-empty, whitespace-free; `gaps[k]` sits between `literals[k]` and `literals[k + 1]`. */
  literals: string[];
  gaps: Gap[];
  trail: Gap | undefined;
}

// Horizontal whitespace is JS `\s` minus the newline, the class oldText is
// split on; the RE2 pattern took only ASCII there, so an NBSP oldText could
// not match the same NBSP in the file. U+FEFF is left out: as a file-leading
// BOM it would be absorbed as indentation and copied onto every new line.
//
// Char-code loops, not sticky regexes: a repetitive file can walk the gaps of
// every candidate, and a regex call per gap made that ten times slower. The
// non-ASCII half is spelled out too: a regex per unit made one long gap of NBSP
// the longest stall in the walk, which cannot yield inside a gap.
const isSpace = (code: number): boolean =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  (code >= 0xa0 &&
    (code === 0xa0 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000));
const isHorizontal = (code: number): boolean => code !== 10 && isSpace(code);

function skipHorizontal(content: string, at: number): number {
  let pos = at;
  while (pos < content.length && isHorizontal(content.charCodeAt(pos))) pos += 1;
  return pos;
}

function buildFlexSpec(oldText: string): FlexSpec {
  // `split` on whitespace puts text at even indices and whitespace runs at odd ones.
  const tokens = oldText.split(/(\s+)/u);
  const last = tokens.length - 1;
  const spec: FlexSpec = { lead: undefined, literals: [], gaps: [], trail: undefined };
  for (const [i, token] of tokens.entries()) {
    if (i % 2 === 0) {
      if (token !== '') spec.literals.push(token);
      continue;
    }
    const leading = i === 1 && tokens[0] === '';
    const trailing = i === last - 1 && tokens[last] === '';
    let gap: Gap;
    if (token.includes('\n')) {
      gap =
        leading || trailing
          ? {
              kind: 'lines',
              count: token.split('\n').length - 1,
              tail: !(trailing && token.endsWith('\n')),
            }
          : { kind: 'lines', count: undefined, tail: true };
    } else {
      const required = /\w$/.test(tokens[i - 1] ?? '') && /^\w/.test(tokens[i + 1] ?? '');
      gap = { kind: 'horizontal', required };
    }
    if (leading) spec.lead = gap;
    else if (trailing) spec.trail = gap;
    else spec.gaps.push(gap);
  }
  return spec;
}

/** Where a gap starting at `at` ends, or -1 when the content there does not fit it. */
function walkGap(content: string, at: number, gap: Gap): number {
  if (gap.kind === 'horizontal') {
    const end = skipHorizontal(content, at);
    return gap.required && end === at ? -1 : end;
  }
  if (gap.count === undefined) {
    let pos = at;
    let newline = false;
    for (let code = content.charCodeAt(pos); isSpace(code); code = content.charCodeAt(++pos)) {
      newline ||= code === 10;
    }
    return newline ? pos : -1;
  }
  let pos = at;
  for (let n = 0; n < gap.count; n++) {
    pos = skipHorizontal(content, pos);
    if (content[pos] !== '\n') return -1;
    pos += 1;
  }
  return gap.tail ? skipHorizontal(content, pos) : pos;
}

/**
 * Where the leading gap ending at `at` starts, never below `floor`, or -1.
 * Walking back as far as it fits gives the leftmost start.
 */
function walkLeadBack(content: string, at: number, gap: Gap, floor: number): number {
  const back = (pos: number): number => {
    let p = pos;
    while (p > floor && isHorizontal(content.charCodeAt(p - 1))) p -= 1;
    return p;
  };
  if (gap.kind === 'horizontal') return back(at);
  let pos = back(at);
  for (let n = 0; n < (gap.count ?? 0); n++) {
    if (pos <= floor || content[pos - 1] !== '\n') return -1;
    pos = back(pos - 1);
  }
  return pos;
}

/** Where a match whose first literal sits at `at` ends, or -1. */
function walkForward(content: string, at: number, spec: FlexSpec): number {
  let pos = at + (spec.literals[0]?.length ?? 0);
  for (const [k, gap] of spec.gaps.entries()) {
    pos = walkGap(content, pos, gap);
    const literal = spec.literals[k + 1] ?? '';
    if (pos === -1 || !content.startsWith(literal, pos)) return -1;
    pos += literal.length;
  }
  return spec.trail ? walkGap(content, pos, spec.trail) : pos;
}

/**
 * Yield between candidates. One candidate's walk moves forward only, so it
 * costs at most one pass over the file: under 50 ms at the default file size.
 */
const WALK_SLICE_MS = 5;
const PREFIX_UNITS = 16;

/**
 * `content.indexOf(literal, from)` that yields `undefined` each WALK_SLICE_MS and
 * returns the index (-1 for none). V8's indexOf goes roughly quadratic on a long
 * repetitive literal, so it searches a short prefix and verifies the rest.
 */
function* findFrom(content: string, literal: string, from: number): Generator<undefined, number> {
  const prefix = literal.slice(0, PREFIX_UNITS);
  let last = Date.now();
  let i = content.indexOf(prefix, from);
  while (i !== -1) {
    if (content.startsWith(literal, i)) return i;
    if (Date.now() - last >= WALK_SLICE_MS) {
      yield undefined;
      last = Date.now();
    }
    i = content.indexOf(prefix, i + 1);
  }
  return -1;
}

/**
 * Leftmost non-overlapping matches of oldText's whitespace-flexible form,
 * scanning content from `from` as if `content.slice(from)` were all there is,
 * with offsets into the full content. Lazy, so a caller can stop after a few.
 * Yields an `undefined` each time the walk has run for WALK_SLICE_MS: gaps
 * sweep the content, so a candidate's walk is not bounded by oldText.
 */
function* flexWalk(
  content: string,
  oldText: string,
  from: number,
): Generator<FlexMatch | undefined> {
  const spec = buildFlexSpec(oldText);
  const first = spec.literals[0];
  if (first === undefined) return;
  // Every candidate's first literal starts with non-whitespace and a leading
  // gap walks back over whitespace only, so candidate starts rise with the
  // literal's offset and the first hit that fits is the leftmost match.
  let floor = from;
  let at = yield* findFrom(content, first, floor);
  let last = Date.now();
  while (at !== -1) {
    if (Date.now() - last >= WALK_SLICE_MS) {
      yield undefined;
      last = Date.now();
    }
    const start = spec.lead ? walkLeadBack(content, at, spec.lead, floor) : at;
    const end = start === -1 ? -1 : walkForward(content, at, spec);
    if (end === -1) {
      at = yield* findFrom(content, first, at + 1);
      continue;
    }
    yield { start, length: end - start };
    floor = end;
    at = yield* findFrom(content, first, floor);
  }
}

/**
 * Where `oldText` matches. `count` is non-overlapping occurrences, except that a
 * lone match with a second one overlapping it counts two (`abab` in `ababab`),
 * since either is a span the caller could have meant — the count is exact only
 * when it answers "once or not". Only the count and the first few starts are
 * kept: a short oldText in a large file can match millions of times.
 */
async function findEditMatches(
  content: string,
  oldText: string,
  ignoreWhitespace: boolean,
  tick: () => Promise<boolean>,
  signal: AbortSignal | undefined,
): Promise<EditMatches> {
  const found: EditMatches = { first: undefined, count: 0, starts: [], truncated: false };
  // Returns true once the match is known ambiguous: applyEdits only needs
  // 0 / 1 / >1 and a few starts, and counting every occurrence of a short
  // oldText in a big file is wasted work (seconds under re2-wasm).
  const add = (startIndex: number, length: number): boolean => {
    found.first ??= { startIndex, length };
    found.count += 1;
    if (found.starts.length < MAX_REPORTED_MATCH_LINES) found.starts.push(startIndex);
    found.truncated = found.count > MAX_REPORTED_MATCH_LINES;
    return found.truncated;
  };

  if (ignoreWhitespace) {
    // Make whitespace flexible (tolerate indentation/spacing differences)
    // without letting it cross line boundaries: a whitespace run that contains
    // a newline keeps at least one newline, so a single-line oldText cannot
    // match across a newline and a multi-line oldText cannot collapse onto one
    // line. Horizontal whitespace stays mandatory between word characters so
    // adjacent identifiers are not merged. A newline run at either edge of
    // oldText matches exactly, so the edit cannot reach past the lines the
    // caller named.
    const scan = async (from: number): Promise<void> => {
      for (const match of flexWalk(content, oldText, from)) {
        if (match === undefined) {
          if (await tick()) signal?.throwIfAborted();
          continue;
        }
        if (add(match.start, match.length)) return;
        if (from > 0) return;
      }
    };
    await scan(0);
    // flexWalk resumes past each match, so a second match overlapping the
    // first is never reported; look once more from just past its first
    // non-whitespace character. Starting inside the leading whitespace would
    // re-find the same occurrence, since a leading run walks back over it.
    if (found.count === 1 && found.first) {
      const { startIndex, length } = found.first;
      const lead = content.slice(startIndex, startIndex + length).search(/\S/u);
      await scan(afterCodePoint(content, startIndex + lead));
    }
    return found;
  }

  // Non-overlapping, so the scan stays linear on repetitive content; the one
  // overlap that matters — a second match inside the only one — is checked after.
  const indexOf = async (from: number): Promise<number> => {
    const walk = findFrom(content, oldText, from);
    for (let r = walk.next(); ; r = walk.next()) {
      if (r.done) return r.value;
      if (await tick()) signal?.throwIfAborted();
    }
  };
  for (let i = await indexOf(0); i !== -1; i = await indexOf(i + oldText.length)) {
    if (add(i, oldText.length)) break;
  }
  if (found.count === 1 && found.first) {
    const overlap = await indexOf(afterCodePoint(content, found.first.startIndex));
    if (overlap !== -1) add(overlap, oldText.length);
  }
  return found;
}

/** The UTF-16 offset just past the code point at `index`, so a surrogate pair is never split. */
function afterCodePoint(content: string, index: number): number {
  return index + ((content.codePointAt(index) ?? 0) > 0xffff ? 2 : 1);
}

const indentOf = (line: string): string => /^\s*/u.exec(line)?.[0] ?? '';

// The flexible match absorbs the file's indentation, so newText is mapped back
// onto the matched lines. Pairs come from the non-blank lines of oldText and
// matched, which correspond one to one under ignoreWhitespace.
function reindentNewText(
  newText: string,
  oldText: string,
  matched: string,
  atLineStart: boolean,
): string {
  const counted = (line: string, i: number): boolean => /\S/u.test(line) && (i > 0 || atLineStart);
  const indents = (text: string): string[] =>
    text.split('\n').flatMap((line, i) => (counted(line, i) ? [indentOf(line)] : []));
  const from = indents(oldText);
  const to = indents(matched);
  const lines = newText.split('\n');
  const positional = lines.filter(counted).length === from.length;
  // newText already in the file's indentation (only oldText was flattened) is
  // kept as written, so the match's indent is not added a second time. Only a
  // deeper file indent can double up; a shallower one keeps the relative mapping.
  if (positional) {
    const pairs = lines
      .filter(counted)
      .map((line, k) => ({ own: indentOf(line), base: from[k] ?? '', target: to[k] ?? '' }));
    // Every line decides, the first too: a flat first line over indented ones is
    // a new nesting level, which only the relative mapping keeps.
    const judged = pairs.filter((p) => p.base !== p.target);
    const alreadyPlaced =
      judged.length > 0 &&
      judged.every(
        ({ own, base, target }) => target.length > base.length && own.startsWith(target),
      );
    if (alreadyPlaced) return newText;
  }
  // Indexed once, so a line finds its indent without scanning every one of `from`.
  const firstIndex = new Map<string, number>();
  for (const [k, ind] of from.entries()) if (!firstIndex.has(ind)) firstIndex.set(ind, k);
  const lengths = [...new Set(from.map((ind) => ind.length))].sort((a, b) => b - a);
  let next = 0;
  return lines
    .map((line, i) => {
      if (!counted(line, i)) return line;
      const own = indentOf(line);
      let j = positional ? next++ : -1;
      if (!positional) {
        // The longest indent that prefixes the line; on a tie the earliest.
        const len = lengths.find((n) => n <= own.length && firstIndex.has(own.slice(0, n)));
        j = len === undefined ? -1 : (firstIndex.get(own.slice(0, len)) ?? -1);
      }
      const base = from[j];
      const target = to[j];
      if (base === undefined || target === undefined) return line;
      // A line shallower than oldText's still lands at the match's indent, not column 0.
      return target + line.slice((own.startsWith(base) ? base : own).length);
    })
    .join('\n');
}

function ambiguousEditError(
  content: string,
  found: EditMatches,
  editIndex: number,
  shifted: boolean,
): FsError {
  const lines = [
    ...new Set(found.starts.map((start) => content.slice(0, start).split('\n').length)),
  ];
  const label = lines.length === 1 ? 'line' : 'lines';
  const more = found.count > found.starts.length ? ', ...' : '';
  // Offsets come from the content as earlier edits in this call left it, which
  // is not the file the caller read once one of them has applied.
  const where = shifted ? ' after earlier edits' : '';
  const count = found.truncated ? `at least ${String(found.count)}` : String(found.count);
  return new FsError(
    ErrorCode.INVALID_INPUT,
    `edits[${String(editIndex)}]: oldText matches ${count} places${where} ` +
      `(${label} ${lines.join(', ')}${more}). Add surrounding lines so it matches once.`,
  );
}

export async function applyEdits(
  content: string,
  view: TextView,
  edits: readonly EditSpec[],
  ignoreWhitespace: boolean,
  signal: AbortSignal | undefined,
): Promise<AppliedEdits> {
  const tick = createYielder(signal);
  let newContent = content;
  let appliedEdits = 0;
  let whitespaceMatches = 0;
  const unmatchedEdits: string[] = [];
  let firstUnmatched: { oldText: string; content: string } | undefined;
  const ambiguousFlex: number[] = [];

  for (const [index, edit] of edits.entries()) {
    if (await tick()) signal?.throwIfAborted();
    // The file is decoded UTF-8, so its pairs are whole; a lone half in oldText
    // can only match half of one and would leave the other half in the file.
    if (!edit.oldText.isWellFormed()) {
      throw new FsError(
        ErrorCode.INVALID_INPUT,
        `edits[${String(index)}]: oldText has an unpaired surrogate, which would split a character in the file.`,
      );
    }
    // The Mark rule (GLOSSARY): the Text view decides when a leading U+FEFF is the file's mark.
    const typed = view.accept(edit.oldText);
    const locate = (flex: boolean) =>
      view.locate(
        async (needle) => {
          const text = needle(typed);
          const hit = await findEditMatches(newContent, text, flex, tick, signal);
          return hit.first
            ? {
                value: { found: hit, first: hit.first, oldText: text },
                start: hit.first.startIndex,
              }
            : undefined;
        },
        [typed],
      );
    let landing = await locate(ignoreWhitespace);
    // Retry a miss once ignoring whitespace; only a single tolerant match applies.
    let flexible = ignoreWhitespace;
    if (!landing && !ignoreWhitespace) {
      const retry = await locate(true);
      if (retry?.value.found.count === 1) {
        landing = retry;
        flexible = true;
        whitespaceMatches += 1;
      } else if (retry) ambiguousFlex.push(retry.value.found.count);
    }
    if (!landing) {
      firstUnmatched ??= { oldText: typed, content: newContent };
      unmatchedEdits.push(edit.oldText);
      continue;
    }
    const { found, first, oldText } = landing.value;
    const newText = view.place(view.accept(edit.newText), landing.start);

    // A second match is an error rather than a pick: splicing the first would
    // edit a block the caller may not have meant and still report success.
    if (found.count > 1) throw ambiguousEditError(newContent, found, index, appliedEdits > 0);

    const end = first.startIndex + first.length;
    // A flexible match starts after the indent of its first line; take that
    // indent into the match so newText's first line is placed, not appended.
    let start = first.startIndex;
    if (flexible) {
      let lineStart = start;
      while (
        lineStart > 0 &&
        (newContent[lineStart - 1] === ' ' || newContent[lineStart - 1] === '\t')
      )
        lineStart -= 1;
      if (lineStart === 0 || newContent[lineStart - 1] === '\n') start = lineStart;
    }
    // The flexible match absorbs the file's indentation, so newText is mapped back onto it.
    const replacement = flexible
      ? reindentNewText(
          newText,
          oldText,
          newContent.slice(start, end),
          start === 0 || newContent[start - 1] === '\n',
        )
      : newText;
    newContent = newContent.slice(0, start) + replacement + newContent.slice(end);
    appliedEdits += 1;
  }

  return {
    content: newContent,
    appliedEdits,
    unmatchedEdits,
    whitespaceMatches,
    ...(firstUnmatched ? { firstUnmatched } : {}),
    ...(ambiguousFlex.length > 0 ? { ambiguousFlex } : {}),
  };
}
