/**
 * Patch applier for applying unified diffs to file content
 *
 * This module provides functionality to apply unified diffs (both forward and reverse)
 * to file content, supporting the undo system.
 */

import { applyPatch, parsePatch, StructuredPatch } from 'diff';
import { parseUnifiedDiff } from './diffUtils.js';
import { logger } from '../services/Logger.js';

/** Shorter lines, such as a lone brace, are too guessable to identify a region. */
const MIN_DISTINCTIVE_LENGTH = 8;

/** Current-file lines quoted in a failed hunk, enough to correct it without another read. */
const MAX_EXCERPT_LINES = 40;
const MAX_EXCERPT_LINE_LENGTH = 200;

/**
 * Result of a patch application attempt
 */
export interface PatchResult {
  success: boolean;
  content?: string;
  error?: string;
  /** Structured error details (if patch failed) */
  error_details?: {
    message: string;
    operation: string;
  };
}

export interface AppliedModelPatch extends PatchResult {
  /** Original-file line ranges whose exact text anchors the patch. */
  contextualMatches?: number[];
  readRanges?: Array<{ start: number; end: number }>;
  /** Old-to-new line mappings for each applied hunk, in source order. */
  editRanges?: Array<{
    oldStart: number;
    oldEnd: number;
    newStart: number;
    newEnd: number;
  }>;
  hunkCount?: number;
}

/**
 * Treat hunk ranges as location hints, not model-authored bookkeeping.
 * Unified diff parsers require their counts to exactly match the body even
 * though the body already contains that information. Recompute the counts so
 * a correct contextual edit is not rejected for an arithmetic mistake.
 *
 * A bare `@@` header (optionally followed by section text, e.g. `@@ def f():`)
 * carries no location at all. It is rewritten to a numeric header so the diff
 * parser accepts it, and its ordinal is reported in `bareHunks` so the caller
 * locates it purely by unique context instead of trusting the placeholder.
 */
function normalizeModelPatchHunkCounts(diffContent: string): { text: string; bareHunks: Set<number> } {
  const lines = diffContent.replace(/\r\n/g, '\n').split('\n');
  const bodyEnd = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const headerPattern = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;
  const bareHeaderPattern = /^@@(?:\s+(?!-\d)(.*?))?\s*$/;
  const bareHunks = new Set<number>();
  let hunkOrdinal = -1;

  for (let index = 0; index < bodyEnd; index++) {
    const match = headerPattern.exec(lines[index]!);
    const bare = match ? null : bareHeaderPattern.exec(lines[index]!);
    if (!match && !bare) continue;
    hunkOrdinal++;

    let oldLines = 0;
    let newLines = 0;
    for (let bodyIndex = index + 1; bodyIndex < bodyEnd; bodyIndex++) {
      let line = lines[bodyIndex]!;
      // No hunk body line can start with `@@`: body lines begin with a space,
      // `+`, `-` or `\`. Stop at the next numeric or bare header.
      if (line.startsWith('@@')) break;
      if (line.startsWith('--- ') && lines[bodyIndex + 1]?.startsWith('+++ ')) break;
      if (line.startsWith('\\ No newline at end of file')) continue;

      // Models commonly omit the single context marker on an unchanged blank
      // line. Its location inside a hunk makes the intended meaning unambiguous.
      if (line === '') {
        line = ' ';
        lines[bodyIndex] = line;
      }

      if (!line.startsWith('+')) oldLines++;
      if (!line.startsWith('-')) newLines++;
    }

    if (match) {
      lines[index] = `@@ -${match[1]},${oldLines} +${match[2]},${newLines} @@${match[3]}`;
    } else {
      bareHunks.add(hunkOrdinal);
      const section = bare![1] ? ` ${bare![1]}` : '';
      lines[index] = `@@ -1,${oldLines} +1,${newLines} @@${section}`;
    }
  }

  return { text: lines.join('\n'), bareHunks };
}

/**
 * Create a structured patch error
 *
 * @param message - Human-readable error message
 * @param operation - Operation that failed
 * @returns PatchResult with error details
 */
function createPatchError(message: string, operation: string) {
  return {
    success: false as const,
    error: message,
    error_details: {
      message,
      operation,
    },
  };
}

/**
 * Apply a unified diff to content
 *
 * @param diffContent - Unified diff string
 * @param currentContent - Current file content to apply diff to
 * @param reverse - If true, apply the diff in reverse (for undo)
 * @returns Result with new content or error
 */
export function applyUnifiedDiff(
  diffContent: string,
  currentContent: string,
  reverse: boolean = false
): PatchResult {
  try {
    if (!diffContent || !diffContent.trim()) {
      return createPatchError('Empty diff content', 'applyUnifiedDiff');
    }

    // Parse the diff
    const parsed = parseUnifiedDiff(diffContent);
    if (!parsed) {
      return createPatchError('Failed to parse diff content', 'applyUnifiedDiff');
    }

    // If reverse, swap the hunks' operations
    let patchToApply = diffContent;
    if (reverse) {
      patchToApply = reverseDiff(parsed);
    }

    // Apply the patch
    let result = applyPatch(currentContent, patchToApply);

    if (result === false || result === undefined) {
      return createPatchError('Failed to apply patch - content mismatch or invalid patch', 'applyUnifiedDiff');
    }

    // Fix a bug in the diff library where applying patches to empty strings adds a leading newline
    // When reversing a deletion (currentContent is empty, result should not start with newline)
    if (currentContent === '' && result.startsWith('\n')) {
      result = result.substring(1) + '\n';
    }

    return { success: true, content: result };
  } catch (error) {
    logger.error('Failed to apply patch:', error);
    return createPatchError(
      error instanceof Error ? error.message : 'Unknown error',
      'applyUnifiedDiff'
    );
  }
}

/** Check one file diff before its headers can be discarded by a multi-entry edit. */
export function parseModelPatch(diffContent: string) {
  if (!diffContent || !diffContent.trim()) {
    return createPatchError('Patch cannot be empty', 'applyModelPatch');
  }

  let patches: StructuredPatch[];
  let bareHunks: Set<number>;
  try {
    const normalized = normalizeModelPatchHunkCounts(diffContent);
    bareHunks = normalized.bareHunks;
    patches = parsePatch(normalized.text);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unable to parse patch';
    return createPatchError(
      `Invalid unified diff: ${message}`
        + (message.includes('contained invalid line') ? '. Start every line of a hunk with a space (unchanged), - or +.' : ''),
      'applyModelPatch'
    );
  }

  if (patches.length !== 1 || !patches[0] || patches[0].hunks.length === 0) {
    return createPatchError(
      'Patch must contain exactly one file patch with at least one hunk header, for example: @@ -12,3 +12,4 @@ (or a bare @@ when the hunk context is unique in the file).',
      'applyModelPatch'
    );
  }

  const patch = patches[0];
  if (patch.oldFileName === '/dev/null' || patch.newFileName === '/dev/null') {
    return createPatchError(
      'apply-patch only modifies existing files; use write to create files',
      'applyModelPatch'
    );
  }

  return { patch, bareHunks };
}

/**
 * Validate and apply a model-authored, single-file unified diff.
 *
 * Hunk headers may be provided without file headers. Every hunk that targets a
 * non-empty file must carry old-side context or removals. We locate that exact
 * text, including whitespace, before applying. Added text is never reindented
 * or otherwise inferred from the source. Callers can enforce read-before-write against the
 * lines the patch actually targets, even when a hunk's line-number hint drifted.
 */
function applyModelPatchExact(
  diffContent: string,
  currentContent: string
): AppliedModelPatch {
  const parsed = parseModelPatch(diffContent);
  if (!('patch' in parsed)) return parsed;
  const { patch, bareHunks } = parsed;
  const normalizedSource = currentContent.replace(/\r\n/g, '\n');
  const sourceLines = normalizedSource.split('\n');
  const contextualMatches: number[] = [];
  const readRanges: Array<{ start: number; end: number }> = [];
  const editRanges: NonNullable<AppliedModelPatch['editRanges']> = [];
  const located: Array<{ hunk: StructuredPatch['hunks'][number]; ordinal: number; start: number; end: number; unique: boolean }> = [];

  for (const [index, hunk] of patch.hunks.entries()) {
    const oldLines = hunk.lines
      .filter(line => line.startsWith(' ') || line.startsWith('-'))
      .map(line => line.slice(1));

    if (oldLines.length === 0) {
      if (patch.hunks.length !== 1) {
        return createPatchError('An empty-file insertion must use one combined hunk', 'applyModelPatch');
      }
      if (normalizedSource.length !== 0) {
        return createPatchError(
          `Hunk ${index + 1} has no original-file context. Include unchanged or removed lines so the target is unambiguous`,
          'applyModelPatch'
        );
      }
      const addedLines = hunk.lines.filter(line => line.startsWith('+')).length;
      editRanges.push({ oldStart: 1, oldEnd: 0, newStart: 1, newEnd: addedLines });
      continue;
    }

    const candidates: number[] = [];
    for (let start = 0; start + oldLines.length <= sourceLines.length; start++) {
      if (oldLines.every((line, offset) => sourceLines[start + offset] === line)) {
        candidates.push(start);
      }
    }

    // A bare header has no line number, so only a unique context match may
    // locate it; its placeholder start must never "disambiguate" candidates.
    const isBare = bareHunks.has(index);
    const declaredStart = Math.max(0, hunk.oldStart - 1);
    const actualStart = !isBare && candidates.includes(declaredStart)
      ? declaredStart
      : candidates.length === 1
        ? candidates[0]!
        : null;

    if (actualStart === null) {
      const locations = `${candidates.length > 6 ? 'including ' : ''}lines ${candidates.slice(0, 6).map(start => start + 1).join(', ')}`;
      const reason = candidates.length === 0
        ? 'its original lines were not found'
        : isBare
          ? `its original lines match ${candidates.length} locations (${locations}) and a bare @@ header has no line number to disambiguate them; add unchanged context lines or a numeric @@ -N,M +N,M @@ header`
          : `its original lines match ${candidates.length} locations (${locations}) and the @@ line number does not disambiguate them`;
      // Hunk line numbers authored from memory are often stale. When the full
      // context misses, surface exact, unique lines that still exist so the
      // caller can read the right region instead of trusting the stale header
      // or rereading the whole file.
      const uniqueAnchors = oldLines
        .map((line, offset) => ({ line, offset }))
        .filter(({ line }) => line.trim().length >= MIN_DISTINCTIVE_LENGTH)
        .flatMap(({ line, offset }) => {
          const matches = sourceLines
            .map((sourceLine, sourceIndex) => sourceLine === line ? sourceIndex + 1 : 0)
            .filter(Boolean);
          return matches.length === 1 ? [{ line: matches[0]!, start: matches[0]! - 1 - offset }] : [];
        });
      const anchors = [...new Set(uniqueAnchors.map(anchor => anchor.line))].sort((a, b) => a - b).slice(0, 4);
      const anchorHint = anchors.length > 0
        ? ` Exact unique context from this hunk exists near current file line${anchors.length === 1 ? '' : 's'} ${anchors.join(', ')}.`
        : '';
      // Diagnostic only: never use a partial match to authorize a mutation.
      // Compare text only when every surviving unique anchor agrees on one
      // candidate position; conflicting anchors cannot identify a mismatch.
      const starts = [...new Set(uniqueAnchors.map(anchor => anchor.start))];
      let mismatchHint = '';
      if (starts.length === 1) {
        const start = starts[0]!;
        if (start >= 0 && start + oldLines.length <= sourceLines.length) {
          const offset = oldLines.findIndex((line, i) => line !== sourceLines[start + i]);
          if (offset >= 0) {
            const expected = Array.from(oldLines[offset]!);
            const actual = Array.from(sourceLines[start + offset]!);
            let column = 0;
            while (column < expected.length && column < actual.length && expected[column] === actual[column]) column++;
            const from = Math.max(0, column - 30);
            const excerpt = (characters: string[]) => JSON.stringify(
              `${from > 0 ? '…' : ''}${characters.slice(from, from + 90).join('')}${characters.length > from + 90 ? '…' : ''}`,
            );
            mismatchHint = ` At candidate file line ${start + offset + 1}, column ${column + 1}: patch expects ${excerpt(expected)}; file contains ${excerpt(actual)}.`;
          }
        }
      }
      // The anchors say where the hunk belongs, so quote the file there. The
      // most widely supported position wins; a skipped or invented line shifts
      // the anchors after it but not those before.
      const support = (start: number) => uniqueAnchors.filter(anchor => anchor.start === start).length;
      const position = starts.length > 0
        ? Math.max(0, starts.reduce((best, start) => support(start) > support(best) ? start : best))
        : candidates.length === 0 && !isBare && declaredStart < sourceLines.length ? declaredStart : null;
      const from = Math.max(0, (position ?? 0) - 2);
      const excerpt = position === null ? [] : sourceLines
        .slice(from, Math.min(from + MAX_EXCERPT_LINES, position + oldLines.length + 3))
        .map((line, offset) => `${from + offset + 1}\t${line.length > MAX_EXCERPT_LINE_LENGTH ? `${line.slice(0, MAX_EXCERPT_LINE_LENGTH)}…` : line}`);
      const remedy = excerpt.length > 0
        ? `Correct this hunk against the current file and resubmit. Current lines ${from + 1}-${from + excerpt.length}:\n${excerpt.join('\n')}`
        : 'Re-read that narrow region and correct this hunk before resubmitting the patch.';
      return createPatchError(
        `Cannot apply hunk ${index + 1}: ${reason}.${anchorHint}${mismatchHint} ${remedy}`,
        'applyModelPatch'
      );
    }

    located.push({
      hunk, ordinal: index + 1, start: actualStart, end: actualStart + oldLines.length, unique: candidates.length === 1,
    });
  }

  // Every hunk is located against the original file, so the order they were
  // written in carries no meaning. The diff engine consumes source in ascending
  // order, and would duplicate source that two hunks both claim.
  located.sort((a, b) => a.start - b.start);
  if (located.length > 0) patch.hunks = located.map(({ hunk }) => hunk);
  let precedingLineDelta = 0;
  for (const [position, { hunk, ordinal, start, end, unique }] of located.entries()) {
    const previous = located[position - 1];
    if (previous && start < previous.end) {
      const [first, second] = [previous.ordinal, ordinal].sort((a, b) => a - b);
      const last = Math.min(previous.end, end);
      // Merging changes the number of hunks, which correcting one hunk cannot do.
      return createPatchError(
        `Hunks ${first} and ${second} both cover original line${last === start + 1 ? ` ${last}` : `s ${start + 1}-${last}`}. Resubmit the whole patch with them combined into one hunk. No hunks were applied.`,
        'applyModelPatch',
      );
    }
    // A numeric hint alone never establishes that the model knows this region.
    // Quoting unique text exactly does, wherever the model saw it.
    if (unique && hunk.lines.some(line =>
      (line.startsWith(' ') && line.trim()) ||
      (line.startsWith('-') && line.slice(1).trim().length >= MIN_DISTINCTIVE_LENGTH)
    )) {
      contextualMatches.push(start + 1);
    }
    readRanges.push({ start: start + 1, end });
    const newLineCount = hunk.lines
      .filter(line => line.startsWith(' ') || line.startsWith('+'))
      .length;
    const updatedStart = start + 1 + precedingLineDelta;
    editRanges.push({
      oldStart: start + 1,
      oldEnd: end,
      newStart: updatedStart,
      newEnd: updatedStart + newLineCount - 1,
    });
    hunk.oldStart = start + 1;
    hunk.newStart = updatedStart;
    precedingLineDelta += hunk.newLines - hunk.oldLines;
  }

  const result = applyPatch(currentContent, patch);
  if (result === false || result === undefined) {
    return createPatchError(
      'Patch context does not match the current file. Re-read the target region and regenerate the hunk',
      'applyModelPatch'
    );
  }
  if (result === currentContent) {
    return createPatchError('Patch makes no changes', 'applyModelPatch');
  }

  return {
    success: true,
    content: result,
    contextualMatches,
    readRanges,
    editRanges,
    hunkCount: patch.hunks.length,
  };
}

/**
 * Apply a model-authored patch. Exact text always wins. The only accepted
 * decoding fallback is a complete JSON-string payload: it must contain no
 * physical line breaks, parse as one JSON string, and round-trip byte-for-byte
 * through JSON encoding. Partially decoded multiline payloads are necessarily
 * ambiguous with intentional source escapes and are rejected rather than
 * guessed at.
 */
export function applyModelPatch(
  diffContent: string,
  currentContent: string
): AppliedModelPatch {
  const exact = applyModelPatchExact(diffContent, currentContent);
  if (exact.success) return exact;

  // Some providers double-encode the complete JSON string argument, leaving a
  // one-line value whose diff separators are literal `\n` sequences. Only a
  // complete, canonical JSON-string encoding is safe to decode here.
  if (!/[\r\n]/.test(diffContent) && diffContent.includes('\\n')) {
    try {
      const decoded = JSON.parse(`"${diffContent}"`);
      const roundTrip = typeof decoded === 'string'
        ? JSON.stringify(decoded).slice(1, -1)
        : '';
      if (roundTrip === diffContent && /[\r\n]/.test(decoded)) {
        const repaired = applyModelPatchExact(decoded, currentContent);
        if (repaired.success) return repaired;
      }
    } catch {
      // Not a complete JSON-string payload; keep the exact diagnostic.
    }
  }
  return exact;
}

/**
 * Reverse a parsed diff (swap additions and deletions)
 *
 * @param parsed - Parsed diff object
 * @returns Reversed diff as string
 */
function reverseDiff(parsed: StructuredPatch): string {
  const lines: string[] = [];

  // Add header - swap oldFileName and newFileName
  lines.push(`--- ${parsed.newFileName}`);
  lines.push(`+++ ${parsed.oldFileName}`);

  // Process each hunk
  for (const hunk of parsed.hunks) {
    // Swap old and new ranges
    const oldStart = hunk.newStart;
    const oldLines = hunk.newLines;
    const newStart = hunk.oldStart;
    const newLines = hunk.oldLines;

    // Create reversed hunk header
    lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);

    // Reverse the lines (swap + and -)
    for (const line of hunk.lines) {
      if (line.startsWith('+')) {
        lines.push('-' + line.substring(1));
      } else if (line.startsWith('-')) {
        lines.push('+' + line.substring(1));
      } else {
        // Context line (starts with space or is empty)
        lines.push(line);
      }
    }
  }

  // Ensure we end with a newline for proper patch format
  return lines.join('\n') + '\n';
}

/**
 * Simulate applying a patch without actually modifying anything
 *
 * Used for preview functionality in the undo system.
 *
 * @param diffContent - Unified diff string
 * @param currentContent - Current file content
 * @param reverse - If true, simulate reverse application
 * @returns Simulated result content or null if simulation fails
 */
export function simulatePatchApplication(
  diffContent: string,
  currentContent: string,
  reverse: boolean = false
): string | null {
  const result = applyUnifiedDiff(diffContent, currentContent, reverse);
  // Use nullish coalescing (??) instead of || to allow empty strings
  return result.success ? (result.content ?? null) : null;
}
