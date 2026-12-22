/** Production apply-patch interface: contextual unified diff with host-owned preparation. */
import { PreparedTextEditTool, TextEditInputError } from './PreparedTextEditTool.js';
import { snapshotId } from '../services/ReadCache.js';
import type { FunctionDefinition, ToolExecutionContext } from '../types/index.js';
import { assertTextEditContent } from '../utils/textEditContent.js';
import { applyModelPatch } from '../utils/patchApplier.js';
export class ApplyPatchTool extends PreparedTextEditTool {
  readonly description =
    'Modify one existing text file. Prefer focused unified-diff hunks. Use replace_snapshot only for a complete rewrite. Read targets first unless each hunk quotes distinctive original lines exactly and matches uniquely. Your own edits do not require a re-read. Use write only to create new files.';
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
            file_path: {
              type: 'string',
              format: 'local-path',
              description: 'Existing text file to modify.',
            },
            patch: {
              type: 'string',
              description:
                'Unified-diff hunks, for example: @@ -1,3 +1,3 @@\\n unchanged\\n-old\\n+new\\n unchanged. File headers are optional; hunk line counts are derived from the body and line numbers are location hints. A bare @@ header is accepted when the hunk\'s context matches exactly one location.',
            },
            replace_snapshot: {
              type: 'string',
              description: 'Only for a full rewrite. Copy the Snapshot ID from a complete read and put the exact new file text in patch instead of a diff.',
            },
            show_updated_context: {
              type: 'boolean',
              description: 'Return full updated source if it fits the output budget (default false).',
            },
          },
          required: ['file_path', 'patch'],
        },
      },
    };
  }

  protected validateInput(args: Record<string, unknown>): void {
    if (
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).some(key => !['file_path', 'patch', 'replace_snapshot', 'show_updated_context'].includes(key))
    )
      throw new TextEditInputError('Use only file_path, patch and optional replace_snapshot or show_updated_context.');
    if (typeof args.file_path !== 'string' || !args.file_path.trim())
      throw new TextEditInputError('file_path is required');
    if (args.replace_snapshot !== undefined &&
        (typeof args.replace_snapshot !== 'string' || !/^[0-9a-f]{24}$/.test(args.replace_snapshot)))
      throw new TextEditInputError('Use the Snapshot ID from a complete read for a full rewrite.');
    if (typeof args.patch !== 'string' || !args.patch || args.patch.length > 1_000_000)
      throw new TextEditInputError('A nonempty bounded patch is required.');
    try {
      assertTextEditContent(args.patch);
    } catch (error) {
      throw new TextEditInputError(error instanceof Error ? error.message : String(error));
    }
    if (args.show_updated_context !== undefined && typeof args.show_updated_context !== 'boolean')
      throw new TextEditInputError('show_updated_context must be a boolean.');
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
