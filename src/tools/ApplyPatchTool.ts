/** Production apply-patch interface: contextual unified diff with host-owned preparation. */
import { PreparedTextEditTool, TextEditInputError } from './PreparedTextEditTool.js';
import { snapshotId } from '../services/ReadCache.js';
import type { FunctionDefinition, ToolExecutionContext } from '../types/index.js';
import { assertTextEditContent } from '../utils/textEditContent.js';
import { applyModelPatch, parseModelPatch } from '../utils/patchApplier.js';
import { randomUUID } from 'node:crypto';
import { correctHunks } from './patchRetry.js';
import { resolvePath } from '../utils/pathUtils.js';

const MAX_PATCH_LENGTH = 1_000_000;

type FileEdit = { file_path: string; patch: string };

/**
 * Entries for the same file refer to its original text. Keep first-seen file
 * order and hunk order so corrections address the same edits on retry.
 */
function mergeRepeatedFiles(files: FileEdit[]): FileEdit[] {
  const groups = new Map<string, FileEdit[]>();
  for (const edit of files) {
    const key = resolvePath(edit.file_path);
    const group = groups.get(key);
    if (group) group.push(edit);
    else groups.set(key, [edit]);
  }
  if (groups.size === files.length) return files;
  return Array.from(groups.values(), group => {
    const first = group[0]!;
    if (group.length === 1) return first;
    const parts = group.map(({ patch }, index) => {
      const parsed = parseModelPatch(patch);
      if (!('patch' in parsed))
        throw new TextEditInputError(`${first.file_path}: ${parsed.error} No files were changed.`);
      if (!parsed.patch.hunks.some(hunk => hunk.lines.some(line => /^[+-]/.test(line))))
        throw new TextEditInputError(`${first.file_path}: Patch makes no changes. No files were changed.`);
      // Keep bare @@ headers so they still require a unique context match.
      const part = index === 0 ? patch : patch.slice(patch.search(/^@@/m));
      return index === group.length - 1 ? part : part.replace(/\r?\n$/, '');
    });
    return { file_path: first.file_path, patch: parts.join('\n') };
  });
}

export class ApplyPatchTool extends PreparedTextEditTool {
  readonly description =
    'Modify existing text files. Prefer focused unified-diff hunks. Send related changes to several files in one call with files, which applies all of them or none. Use replace_snapshot only for a complete rewrite. Read targets first unless each hunk quotes distinctive original lines exactly and matches uniquely. Your own edits do not require a re-read. Use write only to create new files.';
  protected override readonly unreadAlternative = ', or add unchanged lines around the change so each hunk matches exactly one place';
  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            retry_id: { type: 'string', description: 'Retry an entire rejected edit in this session. Use alone after reading, or with corrections only. All files are checked again.' },
            corrections: {
              type: 'array', description: 'With retry_id only. Replace individual hunks; unlisted hunks and files are retained.',
              items: {
                type: 'object', additionalProperties: false,
                properties: {
                  file_index: { type: 'integer', description: 'One-based file ordinal (1 for a single file).' },
                  hunk_index: { type: 'integer', description: 'One-based hunk ordinal within the file.' },
                  patch: { type: 'string', description: 'One complete replacement @@ hunk, without file headers.' },
                },
                required: ['file_index', 'hunk_index', 'patch'],
              },
            },
            file_path: {
              type: 'string',
              format: 'local-path',
              description: 'Existing text file to modify. Give file_path and patch, or files.',
            },
            patch: {
              type: 'string',
              description:
                'Unified-diff hunks, for example: @@ -1,3 +1,3 @@\\n unchanged\\n-old\\n+new\\n unchanged. File headers are optional; hunk line counts are derived from the body and line numbers are location hints. A bare @@ header is accepted when the hunk\'s context matches exactly one location.',
            },
            files: {
              type: 'array',
              description: 'Edits to several files, instead of file_path and patch. One entry per file. If any patch fails, no file changes.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  file_path: { type: 'string', format: 'local-path', description: 'Existing text file.' },
                  patch: { type: 'string', description: 'Unified-diff hunks for this file.' },
                },
                required: ['file_path', 'patch'],
              },
            },
            replace_snapshot: {
              type: 'string',
              description: 'Only for a full rewrite. Copy only the 24-character ID from read. Put the entire new file in patch.',
            },
            show_updated_context: {
              type: 'boolean',
              description: 'Return full updated source of a single file if it fits the output budget (default false).',
            },
          },
        },
      },
    };
  }

  // Only input is retained, never prepared source, permission or read evidence.
  private readonly retries = new Map<string, { scope: string; registry: object; args: Record<string, unknown> }>();

  private retryScope(context?: ToolExecutionContext) {
    const registry = this.getExecutionRegistry(context);
    const scope = JSON.stringify([registry.get('session_manager')?.getCurrentSession(), this.getReadScopeId(context)]);
    return { registry, scope };
  }

  protected override retryHint(args: Record<string, unknown>, context?: ToolExecutionContext, fileIndex?: number, error?: string) {
    const hunk = error?.match(/^(?:Cannot apply hunk|Hunk) (\d+)\b/)?.[1];
    if (args.replace_snapshot !== undefined || (fileIndex && !hunk)) return '';
    const saved = structuredClone(args);
    for (const edit of this.fileEdits(saved)) (edit as Record<string, unknown>).file_path = resolvePath(edit.file_path as string);
    const id = randomUUID();
    if (this.retries.size >= 8) this.retries.delete(this.retries.keys().next().value!);
    this.retries.set(id, { ...this.retryScope(context), args: saved });
    return `retry_id: ${id}. ` + (fileIndex
      ? `Retry the entire edit with this retry_id and corrections: [{"file_index":${fileIndex},"hunk_index":${hunk},"patch":"<one corrected @@ hunk>"}]. `
      : 'After inspection, retry the entire edit with just retry_id. ');
  }

  override resolveRetry(args: Record<string, unknown>, context?: ToolExecutionContext): Record<string, unknown> {
    if (!args) return args;
    if (args.retry_id === undefined && args.corrections === undefined) {
      if (!Array.isArray(args.files) || args.files.length < 2) return args;
      // Enforce text and size limits on the original input, including every file header.
      this.validateInput(args);
      const files = mergeRepeatedFiles(args.files);
      return files === args.files ? args : { ...args, files };
    }
    if (typeof args.retry_id !== 'string' || Object.keys(args).some(key => !['retry_id', 'corrections'].includes(key)))
      throw new TextEditInputError('Use retry_id with optional corrections only.');
    const entry = this.retries.get(args.retry_id);
    const { scope, registry } = this.retryScope(context);
    if (!entry || entry.scope !== scope || entry.registry !== registry)
      throw new TextEditInputError('Unknown or expired retry_id. Resubmit the full edit.');
    const resolved = structuredClone(entry.args);
    if (args.corrections !== undefined)
      correctHunks(this.fileEdits(resolved) as Array<{ file_path: string; patch: string }>, args.corrections, MAX_PATCH_LENGTH);
    this.validateInput(resolved);
    return resolved;
  }

  protected override fileEdits(args: Readonly<Record<string, unknown>>) {
    return Array.isArray(args.files) ? args.files as Array<Readonly<Record<string, unknown>>> : [args];
  }

  protected validateInput(args: Record<string, unknown>): void {
    if (
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).some(key => !['file_path', 'patch', 'files', 'replace_snapshot', 'show_updated_context'].includes(key))
    )
      throw new TextEditInputError('Use only file_path and patch, or files, with optional replace_snapshot or show_updated_context.');
    if (args.show_updated_context !== undefined && typeof args.show_updated_context !== 'boolean')
      throw new TextEditInputError('show_updated_context must be a boolean.');
    if (args.files !== undefined) {
      if (['file_path', 'patch', 'replace_snapshot'].some(key => args[key] !== undefined) || args.show_updated_context)
        throw new TextEditInputError('files replaces file_path and patch, and cannot be combined with replace_snapshot or show_updated_context.');
      if (!Array.isArray(args.files) || !args.files.length)
        throw new TextEditInputError('files must list at least one file.');
      let size = 0;
      for (const file of args.files) {
        if (!file || typeof file !== 'object' || Object.keys(file).some(key => !['file_path', 'patch'].includes(key)))
          throw new TextEditInputError('Each files entry must have only file_path and patch.');
        this.validateFileEdit(file);
        size += file.patch.length;
      }
      if (size > MAX_PATCH_LENGTH) throw new TextEditInputError('The combined patches are too large. Split them into several calls.');
      return;
    }
    if (args.replace_snapshot !== undefined &&
        (typeof args.replace_snapshot !== 'string' || !/^[0-9a-f]{24}$/.test(args.replace_snapshot)))
      throw new TextEditInputError('replace_snapshot takes only the 24-character ID from a complete read. Put the new file text in patch, or omit replace_snapshot for a diff.');
    this.validateFileEdit(args);
  }

  private validateFileEdit(edit: Record<string, unknown>): void {
    if (typeof edit.file_path !== 'string' || !edit.file_path.trim())
      throw new TextEditInputError('file_path is required');
    if (typeof edit.patch !== 'string' || !edit.patch || edit.patch.length > MAX_PATCH_LENGTH)
      throw new TextEditInputError('A nonempty bounded patch is required.');
    try {
      assertTextEditContent(edit.patch);
    } catch (error) {
      throw new TextEditInputError(error instanceof Error ? error.message : String(error));
    }
  }
  protected transformSource(args: Readonly<Record<string, unknown>>, source: string,
    absolutePath: string, context?: ToolExecutionContext) {
    if (typeof args.replace_snapshot === 'string') {
      const registry = this.getExecutionRegistry(context);
      const replacement = args.patch as string;
      if (!registry.get('read_state_manager') ||
          !registry.get('read_cache')?.hasSnapshot(absolutePath, this.getReadScopeId(context), args.replace_snapshot) ||
          snapshotId(source) !== args.replace_snapshot)
        throw new TextEditInputError('Missing or stale snapshot. Read the complete file again before replacing it.');
      if (source === replacement) throw new TextEditInputError('Replacement makes no changes.');
      const oldEnd = source.split('\n').length;
      const newEnd = replacement.split('\n').length;
      return { success: true, content: replacement, hunkCount: 1,
        readRanges: [{ start: 1, end: oldEnd }],
        editRanges: [{ oldStart: 1, oldEnd, newStart: 1, newEnd }] };
    }
    const applied = applyModelPatch(args.patch as string, source);
    if (applied.success && applied.contextualMatches?.length) {
      const matched = new Set(applied.contextualMatches);
      applied.readRanges = applied.readRanges?.filter(range => !matched.has(range.start));
    }
    // An existing empty file still requires observation in this agent's scope.
    if (source === '' && applied.success) applied.readRanges = [{ start: 1, end: 1 }];
    return applied;
  }
}
