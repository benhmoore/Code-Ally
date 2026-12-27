/** Shared immutable preparation, scoped preview, and atomic text-edit publication. */

import * as fs from 'fs/promises';
import { assertTextEditContent, decodeTextEditSource } from '../utils/textEditContent.js';
import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import type { ToolExecutionContext, ToolResult, FunctionDefinition } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import { plural } from '../utils/format.js';
import { resolvePath, displayPath } from '../utils/pathUtils.js';
import { validateIsFile } from '../utils/pathValidator.js';
import { type AppliedModelPatch } from '../utils/patchApplier.js';
import { checkFilesAfterModification } from '../utils/fileCheckUtils.js';
import { combineFileDiffs, type ChangePreview } from '../utils/diffUtils.js';
import { linesOf } from '../utils/fileUtils.js';
import { editTargets } from '../utils/editTargets.js';
import { formatError } from '../utils/errorUtils.js';
import { CONTEXT_SIZES, TOKEN_MANAGEMENT } from '../config/constants.js';
import { fileMutationCoordinator } from '../services/FileMutationCoordinator.js';

export interface PreparedTextEdit {
  absolutePath: string;
  /** Device and inode, so two spellings of one file are recognized. */
  identity: string;
  originalContent: string;
  modifiedContent: string;
  readRanges: NonNullable<AppliedModelPatch['readRanges']>;
  editRanges: NonNullable<AppliedModelPatch['editRanges']>;
  hunkCount: number;
}

export class TextEditInputError extends Error {
  constructor(
    message: string,
    readonly suggestion?: string
  ) {
    super(message);
  }
}

export abstract class PreparedTextEditTool extends BaseTool {
  override readonly argumentCompaction = {
    payloadPaths: [['patch'], ['files', '*', 'patch'], ['corrections', '*', 'patch'], ['old_text'], ['new_text']],
    durableReceipt: 'successful-tool-result',
  } as const;
  readonly name = 'apply-patch';
  abstract readonly description: string;
  readonly capabilities = [ToolCapability.FsRead, ToolCapability.FsWrite] as const;

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  abstract getFunctionDefinition(): FunctionDefinition;
  protected abstract validateInput(args: Record<string, unknown>): void;
  /** Another way to edit lines this agent has not read, when the edit format offers one. */
  protected readonly unreadAlternative: string = '';

  protected decodeSource(bytes: Uint8Array): string {
    try {
      return decodeTextEditSource(bytes);
    } catch (error) {
      throw new TextEditInputError(error instanceof Error ? error.message : String(error));
    }
  }
  protected abstract transformSource(args: Readonly<Record<string, unknown>>, source: string,
    absolutePath: string, context?: ToolExecutionContext): AppliedModelPatch;
  /** One entry per file, each with its own file_path and edit payload. */
  protected fileEdits(args: Readonly<Record<string, unknown>>): ReadonlyArray<Readonly<Record<string, unknown>>> {
    return [args];
  }
  private readonly prepared = new WeakMap<
    object,
    {
      signature: string;
      absolutePaths: string;
      value: Promise<readonly Readonly<PreparedTextEdit>[]>;
    }
  >();

  override releasePreparedInvocation(args: Record<string, unknown>): void {
    this.prepared.delete(args);
  }

  async validateBeforePermission(
    args: Record<string, unknown>,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult | null> {
    try {
      await this.prepare(args, executionContext);
      return null;
    } catch (error) {
      return this.inputError(error);
    }
  }

  protected override async previewChanges(args: Record<string, unknown>): Promise<ChangePreview> {
    const context = this.currentExecutionContext;
    context?.turnInterruptionSignal?.throwIfAborted();
    const prepared = await this.prepare(args, context);
    context?.turnInterruptionSignal?.throwIfAborted();
    return {
      files: prepared.map(({ absolutePath, originalContent, modifiedContent }) => ({ path: absolutePath, before: originalContent, after: modifiedContent })),
      edits: prepared.reduce((total, { hunkCount }) => total + hunkCount, 0),
    };
  }

  private combinedDiff(edits: readonly Readonly<PreparedTextEdit>[], diffs: readonly string[]): string {
    return combineFileDiffs(edits.map((edit, index) => ({ label: displayPath(edit.absolutePath), diff: diffs[index]! })));
  }

  protected async executeImpl(
    args: Record<string, unknown>,
    _toolCallId?: string,
    _isUserInitiated?: boolean,
    _isContextFile?: boolean,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult> {
    this.captureParams(args);

    try {
      const prepared = await this.prepare(args, executionContext);
      const registry = this.getExecutionRegistry(executionContext);
      const readStateManager = registry.get('read_state_manager');
      const showUpdatedContext = args.show_updated_context === true;

      const signals = [this.currentAbortSignal, executionContext?.turnInterruptionSignal].filter(
        (signal): signal is AbortSignal => !!signal
      );
      const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
      abortSignal?.throwIfAborted();
      const published = await this.finalizeEdits(prepared, {
        operationType: 'apply-patch',
        readStateManager,
        executionContext,
        abortSignal,
      });

      const diffs = published.map(edit => edit.diff);
      const single = prepared.length === 1 ? prepared[0] : undefined;
      const response = this.formatSuccessResponse(single ? {
        content: `Updated ${single.absolutePath}`,
        display_content: `Updated ${displayPath(single.absolutePath)}`,
        file_path: single.absolutePath,
        hunks_applied: single.hunkCount,
        diff: diffs[0],
      } : {
        content: `Updated ${prepared.length} files:\n`
          + prepared.map(edit => `${edit.absolutePath} (${plural(edit.hunkCount, 'hunk')})`).join('\n'),
        display_content: `Updated ${prepared.map(edit => displayPath(edit.absolutePath)).join(', ')}`,
        diff: this.combinedDiff(prepared, diffs),
      });
      const patchNumbers = published.map(edit => edit.patchNumber).filter(number => number !== null);
      if (single && patchNumbers.length) response.patch_number = patchNumbers[0];
      else if (patchNumbers.length) response.patch_numbers = patchNumbers;

      // Checked once everything is written, so callers changed along with an API are judged together.
      const checkResult = await checkFilesAfterModification(prepared, { stream: this.currentExecutionContext?.activityStream ?? this.activityStream, agentId: this.currentExecutionContext?.agentId });
      if (checkResult) response.file_check = checkResult;
      if (showUpdatedContext && single) {
        const candidate = {
          ...response,
          updated_content: single.modifiedContent,
          system_reminder: 'Returned source is a snapshot; re-read if the file changed.',
        };
        const contextSize = registry.get('token_manager')?.getContextSize() ?? CONTEXT_SIZES.MEDIUM;
        const allowance = this.getOutputTokenAllowance(
          Math.floor(contextSize * TOKEN_MANAGEMENT.READ_CONTEXT_MAX_PERCENT),
          executionContext
        );
        const admitted = this.admitCompleteResult(candidate, allowance);
        if (admitted) {
          // Admit the complete response before granting observation credit. A
          // concurrent mutation during file checking must not authorize stale bytes.
          await fileMutationCoordinator.run(single.absolutePath, async () => {
            const current = await fs.readFile(single.absolutePath, 'utf8').catch(() => null);
            if (current === single.modifiedContent) {
              readStateManager?.trackRead(
                single.absolutePath,
                1,
                current.split('\n').length,
                this.getReadScopeId(executionContext)
              );
            }
          });
          return admitted;
        }
        response.system_reminder =
          'Full updated content was omitted because it exceeds the output allowance; read the required region.';
      }
      return response;
    } catch (error) {
      if (this.currentAbortSignal?.aborted || executionContext?.turnInterruptionSignal?.aborted)
        return this.formatErrorResponse('Tool execution interrupted before the edit was committed.', 'interrupted');
      if (error instanceof TextEditInputError) return this.inputError(error);
      return this.formatErrorResponse(
        `Failed to edit file: ${formatError(error)}`,
        'system_error',
        'Re-read the target region and retry with current context.'
      );
    }
  }

  resolveRetry(args: Record<string, unknown>, _context?: ToolExecutionContext): Record<string, unknown> {
    return args;
  }

  protected retryHint(_args: Record<string, unknown>, _context?: ToolExecutionContext, _fileIndex?: number, _error?: string): string {
    return '';
  }

  private async prepare(
    invocation: Record<string, unknown>,
    executionContext?: ToolExecutionContext
  ): Promise<readonly Readonly<PreparedTextEdit>[]> {
    const args = this.resolveRetry(invocation, executionContext);
    this.validateInput(args);
    const signature = JSON.stringify(args);
    const resolveAll = () => JSON.stringify(this.fileEdits(args).map(edit => resolvePath(edit.file_path as string)));
    const absolutePaths = resolveAll();
    let entry = this.prepared.get(invocation);
    if (entry && (entry.signature !== signature || entry.absolutePaths !== absolutePaths))
      throw new TextEditInputError('Edit arguments changed after preparation; submit a new action.');
    if (!entry) {
      const snapshot = Object.freeze(structuredClone(args));
      const value = (async () => {
        const prepared: Readonly<PreparedTextEdit>[] = [];
        const edits = this.fileEdits(snapshot);
        for (const [index, edit] of edits.entries()) {
          let result: Readonly<PreparedTextEdit>;
          try {
            result = await this.prepareFile(edit, executionContext);
          } catch (error) {
            if (!(error instanceof TextEditInputError)) throw error;
            const hint = this.retryHint(snapshot, executionContext, index + 1, error.message);
            const message = edits.length === 1 ? error.message : `${edit.file_path}: ${error.message} No files were changed.`;
            throw new TextEditInputError(hint + message, error.suggestion);
          }
          const duplicate = prepared.find(other => other.identity === result.identity);
          if (duplicate)
            throw new TextEditInputError(`${edit.file_path} is listed more than once. Combine its hunks into one entry. No files were changed.`);
          prepared.push(result);
        }
        return Object.freeze(prepared);
      })();
      entry = { signature, absolutePaths, value };
      this.prepared.set(invocation, entry);
    }
    const prepared = await entry.value;
    if (JSON.stringify(args) !== entry.signature || resolveAll() !== entry.absolutePaths)
      throw new TextEditInputError('Edit arguments changed during preparation.');
    const readStateManager = this.getExecutionRegistry(executionContext).get('read_state_manager');
    if (readStateManager) {
      const unread = prepared.flatMap(({ absolutePath, readRanges }) => readRanges.filter(range =>
        !readStateManager.validateLinesRead(
          absolutePath,
          range.start,
          range.end,
          this.getReadScopeId(executionContext)
        ).success
      ).map(range => ({ ...range, absolutePath })));
      if (unread.length) {
        const ranges = unread.map(range =>
          `${range.start}-${range.end}${prepared.length > 1 ? ` of ${displayPath(range.absolutePath)}` : ''}`).join(', ');
        const reads = unread.map(range =>
          `read(file_path="${range.absolutePath}", offset=${range.start}, limit=${range.end - range.start + 1})`
        ).join(', ');
        throw new TextEditInputError(
          this.retryHint(args, executionContext) + `Edit targets unread lines ${ranges}. No complete, verified inspection of these lines is recorded for this agent.`,
          `Use ${reads} before editing${this.unreadAlternative}. Only complete read or grep content lines and verified literal shell reads count; pipelines and transformed output do not.`
        );
      }
    }
    // The immutable source is rechecked exactly once under the finalizer's CAS lock.
    return prepared;
  }

  private async prepareFile(
    edit: Readonly<Record<string, unknown>>,
    executionContext?: ToolExecutionContext
  ): Promise<Readonly<PreparedTextEdit>> {
    const absolutePath = resolvePath(edit.file_path as string);
    const validation = await validateIsFile(absolutePath);
    if (!validation.valid)
      throw new TextEditInputError(
        validation.error ?? 'Target is not a regular file.',
        'Use write to create a new file.'
      );
    const { dev, ino } = await fs.stat(absolutePath);
    const originalContent = this.decodeSource(await fs.readFile(absolutePath));
    const applied = this.transformSource(edit, originalContent, absolutePath, executionContext);
    if (!applied.success || applied.content === undefined)
      throw new TextEditInputError(applied.error ?? 'The edit makes no changes.');
    try {
      assertTextEditContent(applied.content);
    } catch (error) {
      throw new TextEditInputError(error instanceof Error ? error.message : String(error));
    }
    // A patch can name the place behind the final line break, where there is nothing to read.
    const last = linesOf(originalContent).length;
    const readRanges = Object.freeze((applied.readRanges ?? []).map(({ start, end }) =>
      Object.freeze({ start: Math.min(start, last), end: Math.min(end, last) })));
    const editRanges = Object.freeze((applied.editRanges ?? []).map(range => Object.freeze({ ...range })));
    return Object.freeze({
      absolutePath,
      identity: `${dev}:${ino}`,
      originalContent,
      modifiedContent: applied.content,
      readRanges,
      editRanges,
      hunkCount: applied.hunkCount ?? 0,
    }) as unknown as Readonly<PreparedTextEdit>;
  }

  private inputError(error: unknown): ToolResult {
    const inputError = error instanceof TextEditInputError ? error : new TextEditInputError(formatError(error));
    return this.formatErrorResponse(
      `Edit rejected before writing. ${inputError.message}`,
      // The UI hides validation errors. Filesystem failures may need the user.
      error instanceof TextEditInputError ? 'validation_error' : 'file_error',
      inputError.suggestion
    );
  }

  formatSubtext(args: Record<string, unknown>): string | null {
    const targets = editTargets(this.name, args);
    if (targets.length > 1) return `${targets.length} files`;
    const filePath = targets[0] ?? '';
    return filePath.split('/').pop() || filePath || null;
  }

  getSubtextParameters(): string[] {
    return ['file_path', 'files'];
  }
}
