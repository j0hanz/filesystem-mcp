import type { ContentBlock } from '@modelcontextprotocol/server';

import { basename } from 'node:path';

import * as z from 'zod/v4';

import { closestLines } from '../core/closest-lines.ts';
import { MAX_DIFF_SIZE } from '../core/diff-budget.ts';
import { unifiedPatch } from '../core/diff.ts';
import { type AppliedEdits, applyEdits } from '../core/edits.ts';
import { ErrorCode, FsError, type PerPathResult } from '../core/errors.ts';
import type { WrittenFileMeta } from '../core/file-uri.ts';
import { joinRoster, truncateProgressPattern } from '../core/fmt.ts';
import { rewriteFile } from '../core/rewrite.ts';
import {
  defaultFalseBoolean,
  mapSingleOrBatchPaths,
  nonBlankString,
  RequiredPath,
} from '../core/schema.ts';
import { MIB } from '../core/util.ts';
import {
  type BatchResult,
  failureLines,
  isTotalFailure,
  repeatedEntry,
  runOverPaths,
} from './batch.ts';
import { defineTool, type ToolCtx } from './define.ts';

/** A candidate's walk sweeps content through its gaps, so it is not bounded by oldText; walks yield on a time slice instead. */
const MAX_OLD_TEXT_CHARS = MIB;

const EditSpecSchema = z.strictObject({
  oldText: nonBlankString('oldText')
    .max(MAX_OLD_TEXT_CHARS, { error: 'oldText too long (max 1,048,576 chars)' })
    .describe(
      'Exact text to find. It must match exactly once, so include 3-5 lines of context. Several matches fail and list up to 5 line numbers.',
    )
    .meta({ examples: ['const x = 1;', 'function oldName('] }),
  newText: z
    .string()
    .describe('Replacement text. Use an empty string to delete the matched oldText.')
    .meta({ examples: ['const x = 2;', 'function newName(', ''] }),
});
// No `id`, so no `$defs`/`$ref`: this subschema is inlined at both `edits` and
// `files[].edits`. Hoisting it saved ~1.3 kB, but clients whose schema
// converter cannot follow a `$ref` fell back to an opaque pass-through for
// `edit` alone and sent its arguments as a serialized string (issue #51).

const MAX_MULTI_FILES = 5;
const MAX_EDITS_PER_FILE = 100;

const EditFileInputSchema = z
  .strictObject({
    path: RequiredPath.optional().describe(
      'One file to edit; give edits with it. Not allowed with files',
    ),
    edits: z
      .array(EditSpecSchema)
      .min(1)
      .max(MAX_EDITS_PER_FILE)
      .optional()
      .describe(
        'Replacements for path, applied in order; each oldText is matched against the text the earlier edits left. Required with path',
      ),
    files: z
      .array(
        z.strictObject({
          path: RequiredPath.describe('File to edit; each file appears once'),
          edits: z
            .array(EditSpecSchema)
            .min(1)
            .max(MAX_EDITS_PER_FILE)
            .describe(
              'Replacements for this file, applied in order; each oldText is matched against the text the earlier edits left',
            ),
        }),
      )
      .min(1)
      .max(MAX_MULTI_FILES)
      .optional()
      .describe('Batch mode: one entry per file, each with its own edits'),
    dryRun: defaultFalseBoolean(
      'Write nothing; return a unified diff per file. An unmatched oldText is reported instead of failing; an ambiguous one still fails',
    ),
    returnDiff: defaultFalseBoolean(
      'Include the unified diff in a live run. Cut at 20 KB per file.',
    ),
    ignoreWhitespace: defaultFalseBoolean(
      "Match oldText ignoring indentation and spacing, never across line breaks. newText indentation is read relative to oldText and moved onto the match, unless newText already carries the file's indentation. Tried automatically when the exact text has no match",
    ),
  })
  .superRefine((value, ctx) => {
    const hasPath = value.path !== undefined;
    const hasFiles = value.files !== undefined;
    if (hasPath === hasFiles) {
      ctx.addIssue({
        code: 'custom',
        path: ['path'],
        message: "Provide exactly one of 'path' or 'files'",
        input: value,
      });
    }
    if (hasPath && value.edits === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['edits'],
        message: "'edits' required when using 'path'",
        input: value,
      });
    }
    if (hasFiles && value.edits !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['edits'],
        message: "'edits' not allowed with 'files'; each file carries its own edits",
        input: value,
      });
    }
  });

type EditFileValue = Omit<WrittenFileMeta, 'resourceLink'> & {
  path: string;
  modified: string;
  appliedEdits: number;
  linesAdded?: number;
  linesRemoved?: number;
  diff?: string;
  unmatchedEdits?: string[];
  whitespaceMatches?: number;
};

interface EditResult extends AppliedEdits {
  linesAdded?: number;
  linesRemoved?: number;
  diff?: string;
}

async function editOnce(
  filePath: string,
  edits: z.infer<typeof EditSpecSchema>[],
  options: { dryRun: boolean; ignoreWhitespace: boolean; returnDiff: boolean },
  ctx: ToolCtx,
): Promise<{ file: EditFileValue; resourceLink?: ContentBlock }> {
  const done = await rewriteFile(
    {
      fs: ctx.fs,
      path: filePath,
      dryRun: options.dryRun,
      signal: ctx.signal,
      transport: ctx.transport,
      tool: 'edit',
    },
    async (content, view) => {
      const result: EditResult = await applyEdits(
        content,
        view,
        edits,
        options.ignoreWhitespace,
        ctx.signal,
      );
      if (!options.dryRun && result.unmatchedEdits.length > 0) {
        const first = result.firstUnmatched;
        const window = first ? `\n\n${closestLines(first.content, first.oldText)}` : '';
        const many = (result.ambiguousFlex ?? [])
          .map(
            (n) => `; one matched ${String(n)} times ignoring whitespace, add context to pick one`,
          )
          .join('');
        throw new FsError(
          ErrorCode.INVALID_INPUT,
          `no match for oldText ${joinRoster(
            result.unmatchedEdits.map((t) => JSON.stringify(truncateProgressPattern(t))),
            ', ',
          )}; it must match the file exactly${many}${window}`,
          filePath,
        );
      }
      return { content: result.content, result, write: result.appliedEdits > 0 };
    },
  );
  const editResult = done.result;
  // One Myers pass serves both the dry-run preview and the line counts.
  const patch =
    editResult.appliedEdits > 0
      ? await unifiedPatch(basename(done.validPath), done.before, done.after)
      : undefined;
  if (patch !== undefined) {
    editResult.linesAdded = patch.linesAdded;
    editResult.linesRemoved = patch.linesRemoved;
  }
  if (patch !== undefined && (options.dryRun || options.returnDiff)) {
    // A dry run is the preview the caller asked for and keeps its full diff; a live run is capped.
    editResult.diff =
      options.dryRun || patch.text.length <= MAX_DIFF_SIZE
        ? patch.text
        : `${patch.text.slice(0, MAX_DIFF_SIZE)}
// diff cut at ${String(MAX_DIFF_SIZE / 1024)} KB; read the file for the rest.
`;
  }
  if (done.written) {
    ctx.log(
      'info',
      `edit: ${filePath} (${editResult.appliedEdits} edits, +${String(editResult.linesAdded ?? 0)}/-${String(editResult.linesRemoved ?? 0)})`,
      'edit',
    );
  }

  const { resourceLink, validPath, modified, ...fileMeta } = done.report();
  return {
    file: {
      path: validPath,
      ...fileMeta,
      modified,
      appliedEdits: editResult.appliedEdits,
      ...(editResult.appliedEdits > 0 &&
      editResult.linesAdded !== undefined &&
      editResult.linesRemoved !== undefined
        ? { linesAdded: editResult.linesAdded, linesRemoved: editResult.linesRemoved }
        : {}),
      ...(editResult.unmatchedEdits.length > 0
        ? { unmatchedEdits: editResult.unmatchedEdits }
        : {}),
      ...(editResult.whitespaceMatches > 0
        ? { whitespaceMatches: editResult.whitespaceMatches }
        : {}),
      ...(editResult.diff ? { diff: editResult.diff } : {}),
    },
    ...(resourceLink ? { resourceLink } : {}),
  };
}

function formatEditSummary(
  results: readonly PerPathResult<EditFileValue>[],
  dryRun: boolean,
): string {
  const tag = dryRun ? ' [dry run]' : '';
  // Single-file failure: say why here rather than making the caller read
  // structuredContent for the one message that can apply.
  const [only] = results;
  if (results.length === 1 && only && 'error' in only) {
    return `edit: ${only.path} FAILED: ${only.error.code} ${only.error.message}${tag}`;
  }
  const tokens = results.map((r) => {
    if ('error' in r) return `${basename(r.path)} FAILED`;
    const v = r.value;
    if (v.unmatchedEdits && v.unmatchedEdits.length > 0) {
      const quoted = v.unmatchedEdits.map((t) => JSON.stringify(truncateProgressPattern(t)));
      return `${basename(v.path)} NO MATCH ${joinRoster(quoted, ', ')}`;
    }
    // Counts are absent only when the Myers diff hit DIFF_TIMEOUT_MS; the edit still applied.
    if (v.appliedEdits > 0 && v.linesAdded === undefined) {
      return `${basename(v.path)} changed (too many lines to diff)`;
    }
    const added = v.linesAdded ?? 0;
    const removed = v.linesRemoved ?? 0;
    const flex = v.whitespaceMatches
      ? ` (${String(v.whitespaceMatches)} matched ignoring whitespace)`
      : '';
    if (added === 0 && removed === 0) return `${basename(v.path)} (no change)${flex}`;
    return `${basename(v.path)} +${String(added)} -${String(removed)}${flex}`;
  });

  const failed = results.filter((r) => 'error' in r).length;
  const ok = results.length - failed;
  const ratio = failed > 0 ? ` (${String(ok)}/${String(results.length)} ok)` : '';
  // Only a dry run or returnDiff carries a diff, the preview the caller asked for:
  // the structured value ships under `_meta`, which clients do not show the model.
  // A no-op edit still yields a header-only diff; it previews nothing.
  const diffs = results
    .map((r) => ('value' in r ? (r.value.diff ?? '') : ''))
    .filter((d) => d.includes('\n@@'))
    .join('');
  const head = [`edit: ${tokens.join(' · ')}${ratio}${tag}`, ...failureLines(results)].join('\n');
  return `${head}${diffs ? `\n\n${diffs}` : ''}`;
}

export const EDIT = defineTool<typeof EditFileInputSchema, BatchResult<EditFileValue>>({
  name: 'edit',
  title: 'Edit Files',
  description:
    'Replace exact, unique text snippets in up to 5 existing text files. Use when you know the exact text to change. ' +
    'Do not use it for every match of a pattern; use `replace_text` instead. ' +
    'To apply a unified diff, use `patch`; for a new file or a whole rewrite, use `create`. ' +
    'Each file is all or nothing: an unmatched or ambiguous oldText writes nothing to that file, and other files still run; dryRun reports unmatched text instead of failing. ' +
    'An oldText with no exact match is retried ignoring indentation and spacing and applied only if that matches once; the summary says so. ' +
    'Missing, binary, non-UTF-8, and over-size-cap (default 10 MiB) files fail. ' +
    'Returns one summary line per file (+added -removed, NO MATCH, or FAILED); a dry run or returnDiff appends unified diffs. ' +
    'With undo enabled, live runs add an undo id for `undo`, valid 30 minutes.',
  input: EditFileInputSchema,
  readOnlyHint: false,
  deadline: true,
  progress: (args) => {
    const dryLabel = args.dryRun ? ' [dry run]' : '';
    let subject: string;
    if (args.path !== undefined) {
      subject = basename(args.path);
    } else if (args.files !== undefined) {
      subject = `${args.files.length} files`;
    } else {
      subject = 'files';
    }
    return { label: `Edit${dryLabel}`, subject };
  },
  mapPaths: mapSingleOrBatchPaths,
  run: async (args, ctx) => {
    const items =
      args.path !== undefined ? [{ path: args.path, edits: args.edits ?? [] }] : (args.files ?? []);

    // Batch entries run in parallel and each rewrites its file whole, so two
    // entries for one file race: the last write wins and the other's edits are
    // lost while both report success. One entry per file, however spelled.
    const repeat = await repeatedEntry(
      items.map((item) => item.path),
      ctx,
    );
    if (repeat) {
      const [index, first] = repeat;
      throw new FsError(
        ErrorCode.INVALID_INPUT,
        `files.${String(index)}.path: duplicate of files[${String(first)}].path; put every edit for one file in a single entry`,
      );
    }

    const batch = await runOverPaths(items, ctx, ErrorCode.UNKNOWN, ({ path, edits }) =>
      editOnce(path, edits, args, ctx),
    );

    const perPathResults: PerPathResult<EditFileValue>[] = [];
    const resourceLinks: ContentBlock[] = [];
    for (const r of batch.results) {
      if ('error' in r) {
        perPathResults.push({ path: r.path, error: r.error });
        continue;
      }
      perPathResults.push({ path: r.path, value: r.value.file });
      if (r.value.resourceLink) resourceLinks.push(r.value.resourceLink);
    }

    const summaryText = formatEditSummary(perPathResults, args.dryRun);

    return {
      structured: {
        results: perPathResults,
        summary: batch.summary,
      },
      text: summaryText,
      isError: isTotalFailure(batch.summary),
      ...(resourceLinks.length > 0 ? { resources: resourceLinks } : {}),
    };
  },
});
