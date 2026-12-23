import path from 'node:path';
import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { stageRecordedEdits, type StagingResult } from '../services/SessionStaging.js';
import type { FunctionDefinition, ToolResult } from '../types/index.js';
import { formatError } from '../utils/errorUtils.js';
import { displayPath, plural } from '../ui/theme/format.js';
import { resolvePath } from '../utils/pathUtils.js';

/** Lets the model commit its own work from a folder that others are changing too. */
export class StageChangesTool extends BaseTool {
  readonly name = 'stage-changes';
  readonly description =
    'Stage only the edits this session made, leaving other changes in the same files unstaged. Use before committing when other sessions or the user have changes in the working folder. Covers edits made with write, apply-patch and format, not shell commands. Does not commit or change working files.';
  readonly capabilities = [ToolCapability.FsWrite] as const;
  /** The records belong to the session, not to one delegate's task. */
  readonly mainAgentOnly = true;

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
            paths: {
              type: 'array',
              description: 'Files or folders to limit this to. Omit to stage all of this session\'s edits.',
              items: { type: 'string', format: 'local-path' },
            },
          },
          required: [],
        },
      },
    };
  }

  protected async executeImpl(args: { paths?: unknown }): Promise<ToolResult> {
    this.captureParams(args);
    const { paths } = args;
    if (paths !== undefined && (!Array.isArray(paths) || !paths.length || !paths.every(value => typeof value === 'string' && value.trim())))
      return this.formatErrorResponse('paths must list at least one file or folder.', 'validation_error');
    const patches = this.getExecutionRegistry().get('patch_manager');
    if (!patches) return this.formatErrorResponse('This session does not record its edits.', 'system_error');

    let result: StagingResult;
    let complete: boolean;
    try {
      const recorded = await patches.getRecordedEdits();
      complete = recorded.complete;
      const roots = (paths as string[] | undefined)?.map(value => path.normalize(resolvePath(value)).replace(/(?<=.)[/\\]$/, ''));
      const files = roots
        ? recorded.files.filter(({ file }) => roots.some(root => file === root || file.startsWith(root + path.sep) || root === path.sep))
        : recorded.files;
      if (!files.length)
        return this.formatErrorResponse(`This session has no recorded edits${roots ? ' in those paths' : ''}.`, 'validation_error');
      result = await stageRecordedEdits(files, process.cwd(), this.currentAbortSignal);
    } catch (error) {
      if (this.currentAbortSignal?.aborted) throw error;
      return this.formatErrorResponse(`Nothing was staged. ${formatError(error)}`, 'system_error');
    }

    const incomplete = complete ? [] : ['The oldest edits of this long session are no longer recorded and may be missing here.'];
    if (result.problems.length) {
      return this.formatErrorResponse(
        ['Nothing was staged. These files need attention:',
          ...result.problems.map(({ path: file, reason }) => `- ${file}: ${reason}`), ...incomplete].join('\n'),
        'execution_error',
        'Check each file with git diff. If every change in it is yours, use git add for it. Pass the other files as paths to stage them here.'
      );
    }
    const { staged, upToDate, alreadyStaged } = result;
    const mixed = staged.filter(file => file.otherChanges).map(file => file.path);
    return this.formatSuccessResponse({
      content: [
        staged.length ? `Staged this session's edits in ${plural(staged.length, 'file')}:` : 'Nothing new to stage.',
        ...staged.map(file => `- ${file.path} +${file.additions} -${file.deletions}`),
        ...(mixed.length ? [`Changes in the same files that this session did not record, left unstaged: ${mixed.join(', ')}`] : []),
        ...(upToDate.length ? [`Already staged, committed or ignored: ${upToDate.join(', ')}`] : []),
        ...(alreadyStaged.length ? [`Staged before this call, and part of the next commit too: ${alreadyStaged.join(', ')}`] : []),
        ...incomplete,
      ].join('\n'),
    });
  }

  formatSubtext(args: Record<string, unknown>): string | null {
    return Array.isArray(args.paths) ? args.paths.map(value => displayPath(resolvePath(String(value)))).join(', ') : null;
  }

  getSubtextParameters(): string[] {
    return ['paths'];
  }
}
