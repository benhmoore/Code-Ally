/**
 * Utility functions for automatic file checking after modifications
 *
 * Mirrors the FileCheckMixin pattern from Python CodeAlly
 */

import * as fs from 'fs/promises';
import { resolve } from 'node:path';
import { ensureRegistryInitialized, getDefaultRegistry } from '../checkers/CheckerRegistry.js';
import { BUFFER_SIZES } from '../config/constants.js';
import { logger } from '../services/Logger.js';

/**
 * Result of checking a file after modification
 */
export interface PostModificationCheckResult {
  checker: string;
  passed: boolean;
  skipped?: string;
  /** What a pass vouches for. */
  covers?: string;
  errors: Array<{
    /** Set when the error is in another file that this edit broke. */
    file?: string;
    line: number;
    column?: number;
    message: string;
    source?: string;
    marker?: string;
  }>;
  additional_errors?: number;
  /** Previously displayed findings still present; may also be pre-existing. */
  repeated_errors?: number;
  repeated_locations?: Array<{ file?: string; line: number; column?: number }>;
  /** Errors this file already had before the edit, counted but not listed. */
  pre_existing_errors?: number;
  message?: string;
}

/**
 * Check a file after modification and return concise results
 *
 * Only includes errors (not warnings) and limits output to conserve context.
 * Matches Python CodeAlly's FileCheckMixin._check_file_after_modification()
 *
 * @param filePath - Path to file that was modified
 * @param enableChecking - Whether to run checking (default: true)
 * @param originalContent - Content before the edit, to separate errors the edit did not introduce
 * @returns Check results if checker available, null otherwise
 */
export async function checkFileAfterModification(
  filePath: string, enableChecking = true, originalContent?: string, scope?: CheckScope
): Promise<PostModificationCheckResult | null> {
  const history = historyFor(scope, [resolve(filePath)]);
  return summarize(await checkOne(filePath, enableChecking, originalContent, undefined, history), history);
}

type CheckScope = { stream: object; agentId?: string };
type Finding = PostModificationCheckResult['errors'][number];
// Remember only displayed findings, never compiler results. The weak session
// key and bounded agent/edit keys avoid sharing history or retaining sessions.
const sessions = new WeakMap<object, Map<string, Set<string>>>();
function historyFor(scope: CheckScope | undefined, paths: string[]) {
  if (!scope) return;
  const cache = sessions.get(scope.stream) ?? new Map<string, Set<string>>();
  sessions.set(scope.stream, cache);
  const key = JSON.stringify([scope.agentId, paths.sort()]);
  return { cache, key, previous: cache.get(key), repeats: new Map<string, Finding>() };
}
type History = ReturnType<typeof historyFor>;
const identity = (e: Finding) => JSON.stringify([e.file, e.line, e.column, e.message]);

function summarize(result: PostModificationCheckResult | null, history: History) {
  if (!result || !history || result.skipped) return result;
  const { cache, key, repeats } = history;
  cache.delete(key);
  const shown = new Set(result.errors.map(identity));
  for (const id of repeats.keys()) if (shown.size < 100) shown.add(id);
  if (shown.size) cache.set(key, shown);
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
  if (repeats.size) {
    result.repeated_errors = repeats.size;
    result.repeated_locations = [...repeats.values()].slice(0, BUFFER_SIZES.MAX_ERROR_DISPLAY)
      .map(({ file, line, column }) => ({ ...(file && { file }), line, ...(column && { column }) }));
    result.message = `${result.message ? result.message + ' ' : ''}${repeats.size} previously reported error(s) still unresolved.`;
  }
  return result;
}

async function checkOne(
  filePath: string,
  enableChecking: boolean = true,
  originalContent?: string,
  originals?: ReadonlyMap<string, string>, history?: History
): Promise<PostModificationCheckResult | null> {
  if (!enableChecking) {
    return null;
  }

  try {
    // Ensure registry is initialized
    await ensureRegistryInitialized();

    // Read current content
    const content = await fs.readFile(filePath, 'utf-8');

    // Get checker and run check
    const registry = getDefaultRegistry();
    const result = await registry.checkFile(filePath, content, originalContent, originals);

    if (!result) {
      // No checker available for this file type
      return null;
    }

    // Compare messages, not positions: the edit may have moved old errors.
    // Only a failed check pays for the second run.
    const before = new Map<string, number>();
    if (originalContent !== undefined && result.errors.length) {
      const baseline = content === originalContent && !originals ? result
        : await registry.checkFile(filePath, originalContent, undefined, originals);
      for (const { message } of baseline?.errors ?? []) before.set(message, (before.get(message) ?? 0) + 1);
    }
    const ownNewErrors = result.errors.filter(({ message }) => {
      const remaining = before.get(message) ?? 0;
      if (remaining) before.set(message, remaining - 1);
      return remaining === 0;
    });
    const preExistingCount = result.errors.length - ownNewErrors.length;
    // The checker already left out errors the importers had before the edit.
    const repeated = (error: Finding) => {
      if (!history?.previous) return false;
      const finding = originals && !error.file ? { ...error, file: filePath } : error;
      const id = identity(finding);
      if (!history.previous.has(id)) return false;
      history.repeats.set(id, finding);
      return true;
    };
    // Baseline filtering must not silently erase a previously shown failure.
    if (preExistingCount) result.errors.forEach(repeated);
    const newErrors = [...ownNewErrors, ...(result.dependentErrors ?? [])].filter(e => !repeated(e));

    // Only include errors, not warnings (context optimization)
    // Limit to first 10 errors to avoid context overflow
    const errors = originals ? newErrors : newErrors.slice(0, BUFFER_SIZES.MAX_ERROR_DISPLAY);
    const additionalErrorCount = newErrors.length - errors.length;

    // Read content for error context
    const contentLines = content.split('\n');

    const formattedErrors = errors.map((error) => {
      const formatted: any = {
        ...(error.file && { file: error.file }),
        line: error.line,
        message: error.message,
      };

      if (error.column) {
        formatted.column = error.column;
      }

      // Add source code context, which is only at hand for the edited file
      if (!error.file && error.line && error.line >= 1 && error.line <= contentLines.length) {
        const errorLine = contentLines[error.line - 1];
        if (errorLine) {
          formatted.source = errorLine.trim();

          // Add column marker
          if (error.column && error.column > 0) {
            const originalLine = contentLines[error.line - 1];
            if (originalLine) {
              const leadingSpaces = originalLine.length - originalLine.trimStart().length;
              const markerPos = Math.max(0, error.column - leadingSpaces - 1);
              formatted.marker = ' '.repeat(markerPos) + '^';
            }
          }
        }
      }

      return formatted;
    });

    const checkResult: PostModificationCheckResult = {
      checker: result.checker,
      passed: result.passed,
      ...(result.skipped && { skipped: result.skipped }),
      ...(result.covers && { covers: result.covers }),
      errors: formattedErrors,
    };

    if (preExistingCount > 0) {
      checkResult.pre_existing_errors = preExistingCount;
      if (!ownNewErrors.length && !result.dependentErrors?.length) checkResult.message = 'This edit introduced no new errors.';
    }
    // Add count of additional errors if truncated
    if (additionalErrorCount > 0) {
      checkResult.additional_errors = additionalErrorCount;
      checkResult.message = `Showing ${errors.length} of ${newErrors.length} new errors. Fix these first.`;
    }

    return checkResult;
  } catch (error) {
    logger.warn('[fileCheckUtils] Error checking file after modification:', error);
    return null;
  }
}

/** Check files changed by one edit, after all of them are written, as a single result. */
export async function checkFilesAfterModification(
  files: ReadonlyArray<{ absolutePath: string; originalContent: string }>, scope?: CheckScope
): Promise<PostModificationCheckResult | null> {
  // Keep the earliest snapshot for repeated edits to the same path.
  const originals = new Map<string, string>();
  for (const file of files) {
    const path = resolve(file.absolutePath);
    if (!originals.has(path)) originals.set(path, file.originalContent);
  }
  if (originals.size === 1) return checkFileAfterModification(files[0]!.absolutePath, true, files[0]!.originalContent, scope);
  const history = historyFor(scope, [...originals.keys()]);
  const checks: Array<PostModificationCheckResult & { path: string }> = [];
  for (const [absolutePath, originalContent] of originals) {
    const check = await checkOne(absolutePath, true, originalContent, originals, history);
    if (check) checks.push({ ...check, path: absolutePath });
  }
  if (!checks.length) return null;
  const sum = (key: 'additional_errors' | 'pre_existing_errors') => checks.reduce((total, check) => total + (check[key] ?? 0), 0);
  const each = (key: 'skipped' | 'covers') => checks.flatMap(check => check[key] ? [`${check.path}: ${check[key]}`] : []).join('; ');
  // Two edited files can report the same broken importer.
  const unique = new Map<string, PostModificationCheckResult['errors'][number]>();
  for (const check of checks) for (const error of check.errors) {
    const file = error.file ?? check.path;
    const key = JSON.stringify([file, error.line, error.column, error.message]);
    if (!unique.has(key) || !error.file) unique.set(key, { ...error, file });
  }
  const errors = [...unique.values()].slice(0, BUFFER_SIZES.MAX_ERROR_DISPLAY);
  return summarize({
    checker: [...new Set(checks.map(check => check.checker))].join(', '),
    passed: checks.every(check => check.passed),
    ...(each('skipped') && { skipped: each('skipped') }),
    ...(each('covers') && { covers: each('covers') }),
    errors,
    ...(unique.size > errors.length && { additional_errors: unique.size - errors.length }),
    ...(sum('pre_existing_errors') && { pre_existing_errors: sum('pre_existing_errors') }),
    ...(!errors.length && !history?.repeats.size && sum('pre_existing_errors') && { message: 'This edit introduced no new errors.' }),
  }, history);
}
