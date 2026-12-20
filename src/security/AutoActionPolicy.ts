/** Classify operations before invoking a permission model. */
import { redactSensitiveText } from '../utils/redaction.js';
import { readFile, stat } from 'node:fs/promises';
import { applyModelPatch } from '../utils/patchApplier.js';
import { assertTextEditContent, decodeTextEditSource } from '../utils/textEditContent.js';
import path from 'node:path';
import type { AutoGrepReadPlan } from './GrepReadBoundary.js';
import { assessReadCommand, type ReadCommandPlan } from './ReadCommandPlan.js';
import { isProtectedWorkspaceWriteTarget, resolveWorkspaceTarget } from './WorkspaceActionPaths.js';
import { ToolCapability } from '../tools/ToolCapability.js';
import type { ToolPermissionMetadata } from './ToolPermissionMetadata.js';
import { isUserReferencedPath } from './UserReferencedPaths.js';
import { realpath } from 'node:fs/promises';

async function isUserReferencedTarget(value: string, workspaceRoot: string): Promise<boolean> {
  if (value.includes('\0')) return false;
  try {
    return isUserReferencedPath(await realpath(path.resolve(workspaceRoot, value)));
  } catch {
    return false;
  }
}

export interface AutoActionInput {
  toolMetadata?: ToolPermissionMetadata;
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  workspaceRoot: string;
  /** Interactive runs can present a decision about shell effects to the operator. */
  reviewShell?: boolean;
}
export interface AutoActionDecision {
  kind: 'allow' | 'review' | 'ask' | 'deny';
  reason: string;
  effect?: 'workspace_read' | 'workspace_edit' | 'shell';
  review?: Record<string, unknown>;
  readCommand?: ReadCommandPlan;
  grepRead?: AutoGrepReadPlan;
}
const MAX_REVIEW_BYTES = 32 * 1024;
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'tree']);

// A web read sends its input off-machine. Keep credential-like values, large
// payloads and nonstandard endpoints on the interactive approval path.
function routineWebRead(name: 'web-search' | 'web-fetch', args: AutoActionInput['args']): boolean {
  const value = name === 'web-search' ? args.query : args.url;
  if (typeof value !== 'string' || !value.trim() || value.length > (name === 'web-search' ? 512 : 2048)) return false;
  let text = value;
  if (name === 'web-fetch') {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !url.hostname.includes('.') || /\.(?:local|localhost|internal|lan|\d+)\.?$/i.test(url.hostname)) return false;
      // WebFetchTool checks resolved addresses before each request, including redirects.
      text = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      return false;
    }
  }
  if (text.includes('\0') || /[\r\n]|-----BEGIN /i.test(text)) return false;
  if (/(?:^|[?&\s])(?:token|key|signature|sig|auth|code|session|cookie|x-amz-signature)\s*[=:]/i.test(text)) return false;
  if (/(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{12,}/i.test(text)) return false;
  return redactSensitiveText(text) === text;
}

export async function classifyAutoAction(input: AutoActionInput): Promise<AutoActionDecision> {
  const { toolName, args, workspaceRoot } = input;
  const metadata = input.toolMetadata;
  if (metadata?.webReader && metadata.webReader === toolName && metadata.localPaths.length === 0 &&
      metadata.capabilities.length === 1 && metadata.capabilities[0] === ToolCapability.Network) {
    return routineWebRead(metadata.webReader, args)
      ? { kind: 'allow', reason: 'Routine lookup through a built-in web reader.' }
      : ask('Review the destination and any sensitive data before sending this web request.');
  }
  if (toolName === 'bash') {
    if (typeof args.command !== 'string' || !args.command.trim()) return ask('The shell command is missing.');
    if (args.working_dir !== undefined && typeof args.working_dir !== 'string')
      return ask('The command working directory is not a literal path.');
    const workingDirectory =
      typeof args.working_dir === 'string' ? path.resolve(workspaceRoot, args.working_dir) : workspaceRoot;
    const assessment = args.run_in_background === true
      ? undefined
      : await assessReadCommand(args.command, workingDirectory, workspaceRoot);
    if (assessment?.plan) {
      return { kind: 'allow', effect: 'workspace_read', reason: 'Verified read-only workspace command.', readCommand: assessment.plan };
    }
    if (input.reviewShell) {
      return {
        kind: 'review',
        effect: 'shell',
        reason: 'Shell execution can have effects beyond the verified read rules. Check the exact operation against the human task and require a person for significant or uncertain consequences.',
        review: { workingDirectory },
      };
    }
    return ask(assessment?.reason ?? 'Auto could not verify this command as read-only. Review it before allowing.');
  }
  if (READ_TOOLS.has(toolName)) {
    const values =
      toolName === 'read' ? [args.file_path] : toolName === 'tree' ? (args.paths ?? ['.']) : [args.path ?? '.'];
    if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== 'string'))
      return ask('Read targets must be literal workspace paths.');
    let canonicalTarget: string | undefined;
    for (const value of values as string[]) {
      const target = await resolveWorkspaceTarget(value, workspaceRoot, workspaceRoot);
      if (!target) {
        // A file or directory the user named in their own message. Grep is
        // excluded: its read plan is bounded to the workspace root.
        if (toolName !== 'grep' && await isUserReferencedTarget(value, workspaceRoot)) continue;
        return ask('The read target resolves outside the workspace or cannot be resolved.');
      }
      canonicalTarget = target.path;
    }
    const filters = toolName === 'glob' ? (args.patterns ?? args.pattern) : toolName === 'grep' ? args.glob : undefined;
    const patterns = Array.isArray(filters) ? filters : typeof filters === 'string' ? [filters] : [];
    if (
      patterns.some(
        pattern =>
          typeof pattern !== 'string' || path.isAbsolute(pattern) || /[{},!]\//.test(pattern) || pattern.includes('..')
      )
    )
      return ask('The file filter requests an external or unresolved path.');
    if (
      toolName === 'grep' &&
      ((typeof args.type === 'string' && !/^[a-zA-Z0-9_+]+$/.test(args.type)) ||
        (typeof args.glob === 'string' && args.glob.startsWith('-')))
    )
      return ask('Unknown search options require permission.');
    return {
      kind: 'allow',
      effect: 'workspace_read',
      reason: 'Built-in read operation with workspace-scoped targets.',
      ...(toolName === 'grep' && canonicalTarget ? { grepRead: { workspaceRoot, target: canonicalTarget } } : {}),
    };
  }
  if (toolName !== 'write' && toolName !== 'apply-patch') {
    if (
      metadata &&
      metadata.capabilities.every(
        capability => capability === ToolCapability.FsRead || capability === ToolCapability.AppStateWrite
      )
    ) {
      for (const localPath of metadata.localPaths) {
        if (!(await resolveWorkspaceTarget(localPath, workspaceRoot, workspaceRoot))) {
          return ask('The declared local path resolves outside the workspace or cannot be resolved.');
        }
      }
      return {
        kind: 'allow',
        reason: 'Code-owned invocation has only bounded observation or application state effects.',
      };
    }
    return ask("Auto could not verify this operation's effects. Review it before allowing.");
  }
  if (typeof args.file_path !== 'string') return ask('A reviewed edit requires one literal file path.');
  const target = await resolveWorkspaceTarget(args.file_path, workspaceRoot, workspaceRoot);
  if (!target) return ask('The edit target resolves outside the workspace or cannot be resolved.');
  if (
    isProtectedWorkspaceWriteTarget(target) ||
    isProtectedWorkspaceWriteTarget({ path: args.file_path, relativePath: args.file_path })
  )
    return ask(
      'Protected credentials, permission metadata and persistent instructions cannot be authorized by model review.'
    );
  if (toolName === 'apply-patch') {
    if (args.replace_snapshot !== undefined)
      return ask('Full-file replacement requires review of the complete change.');
    if (
      Object.keys(args).some(key => !['file_path', 'patch', 'show_updated_context'].includes(key)) ||
      typeof args.patch !== 'string' ||
      !args.patch.trim() ||
      args.patch.includes('\0') ||
      (args.show_updated_context !== undefined && typeof args.show_updated_context !== 'boolean')
    )
      return ask('The unified edit has no complete, unambiguous patch payload to review.');
  } else if (typeof args.content !== 'string' || args.content.includes('\0')) {
    return ask('The edit has no complete text payload to review.');
  }
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(args));
  } catch {
    return ask('The edit arguments are not serializable.');
  }
  if (bytes > MAX_REVIEW_BYTES)
    return ask('The complete edit exceeds the bounded review size. Request permission or split the edit.');
  try {
    const information = await stat(target.path);
    if (!information.isFile()) return ask('The edit target is not a regular file.');
    if (toolName === 'apply-patch') {
      assertTextEditContent(args.patch as string);
      const source = decodeTextEditSource(await readFile(target.path));
      const applied = applyModelPatch(args.patch as string, source);
      if (!applied.success || applied.content === undefined)
        return ask('The unified patch cannot be applied exactly to the existing target.');
      assertTextEditContent(applied.content);
    }
    if (toolName === 'write') return ask('Creating a new file cannot overwrite an existing target.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || toolName === 'apply-patch')
      return ask('The existing edit target cannot be verified.');
  }
  return {
    kind: 'review',
    effect: 'workspace_edit',
    reason: 'One bounded, ordinary workspace text edit.',
    review: { toolName, target: target.path, arguments: structuredClone(args), bytes },
  };
}

function ask(reason: string): AutoActionDecision {
  return { kind: 'ask', reason };
}
