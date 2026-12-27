/**
 * Tool result content has two distinct consumers: the model and the user.
 *
 * - The MODEL receives the serialized {@link ToolResult} (everything it needs to
 *   reason and make follow-up calls — including internal handles like shell ids).
 * - The USER sees a terminal-rendered view that should omit plumbing the model
 *   needs but a reader does not.
 *
 * These two channels diverge through exactly two gateways defined here, and only
 * here:
 *
 *   - {@link resolveDisplayContent} — the sole source of the user-facing string.
 *   - {@link renderToolResult} — the model-facing text, built from the fields
 *     {@link toModelToolResult} leaves after removing UI and runtime-control ones.
 *
 * A tool opts into a curated user view by setting `display_content`; if it does
 * not, the user simply sees the same `content` the model does. Every display
 * seam (live output chunk, tool-call history, persisted session payload, session
 * resume) resolves through {@link resolveDisplayContent}, and every model
 * serialization passes through {@link toModelToolResult}, so the separation
 * is invariant rather than re-implemented per call site.
 */
import type { Message, ToolResult } from '../types/index.js';
import { isAgentDelegationTool } from '../config/constants.js';

/** What these tools return is for the model alone. */
export function isModelOnlyToolOutput(name: string): boolean {
  return isAgentDelegationTool(name) || name === 'read-history' || name === 'read-checkpoint';
}

/**
 * The single registry of {@link ToolResult} fields that exist purely for terminal
 * display and must never be serialized into the model-facing tool result. To add
 * a new display-only channel, add its key here — both gateways pick it up.
 */
export const DISPLAY_ONLY_RESULT_FIELDS = ['display_content', 'files_read', 'total_lines'] as const;

type DisplayRecord = NonNullable<NonNullable<Message['metadata']>['tool_result']>[string];

/** Characters of a check's error that a session and the transcript keep. */
const MAX_FINDING_LENGTH = 300;

/** Minimal shape the display gateway reads — keeps UI call sites free of the full ToolResult type. */
export interface DisplayableResult {
  content?: string;
  display_content?: string;
}

/**
 * Resolve the string shown to the USER for a tool result. Prefers a tool's
 * curated `display_content`, falling back to the model-facing `content`. This is
 * the only place that rule lives.
 */
export function resolveDisplayContent(result: DisplayableResult | null | undefined): string {
  if (!result) return '';
  return result.display_content ?? result.content ?? '';
}

/**
 * What a session keeps of a result to show it again, beside the wire text of
 * its message. A curated text replaces the content, which the wire text already
 * has. An MCP result shows both.
 */
export function displayRecord(result: ToolResult): DisplayRecord {
  const { content, display_content, files_read, total_lines, total_matches, error, error_type, _mcp, _task } = result;
  return {
    ...((display_content === undefined || _mcp) && { content }),
    ...(display_content !== undefined && { display_content }),
    ...(_mcp && { mcp: _mcp }),
    ...(files_read !== undefined && { files_read }),
    ...(total_lines !== undefined && { total_lines }),
    ...(total_matches !== undefined && { total_matches }),
    ...(error && { error }),
    ...(error_type !== undefined && { error_type }),
    ...(_task && { task: _task }),
    ...(result._shellOutputs && { shellOutputs: result._shellOutputs }),
  };
}

/** What a check says about an edit: why it was skipped, or the first error the edit introduced. Errors from before are not its doing. */
export function checkFinding(check: ToolResult['file_check']): DisplayRecord['file_check'] {
  if (check?.skipped) return { passed: false, skipped: String(check.skipped) };
  const first = check?.passed === false && check.errors?.[0]?.message;
  return first ? { passed: false, errors: [{ message: String(first).slice(0, MAX_FINDING_LENGTH) }] } : undefined;
}

/**
 * Return a shallow clone containing only fields that belong on the model wire.
 * Underscore-prefixed fields are runtime control metadata, never tool output.
 */
export function toModelToolResult<T extends Record<string, any>>(result: T): T {
  const clone: Record<string, any> = { ...result };
  for (const field of DISPLAY_ONLY_RESULT_FIELDS) {
    delete clone[field];
  }
  for (const field of Object.keys(clone)) {
    if (field.startsWith('_')) delete clone[field];
  }
  // The model already has its own call. Keep only details the envelope does not repeat.
  if (clone.error_details && typeof clone.error_details === 'object' && !Array.isArray(clone.error_details)) {
    const details = { ...clone.error_details };
    delete details.tool_name;
    delete details.parameters;
    if (details.suggestion === undefined || details.suggestion === clone.suggestion) delete details.suggestion;
    if (Object.keys(details).length) clone.error_details = details;
    else delete clone.error_details;
  }
  return clone as T;
}

/**
 * The text the model reads for a tool result: the error, short facts one per
 * line, then output exactly as produced. JSON would escape every line break
 * and quote, which costs tokens and makes source and logs harder to read.
 *
 * Failure is signalled by the message's error wrapper, so `success` and
 * `error_type` are not repeated here.
 */
export function renderToolResult(result: Record<string, any>): string {
  const { success: _success, error_type: _errorType, error, suggestion, content, images: _images, ...fields } =
    toModelToolResult(result);
  const facts: string[] = [];
  const blocks: string[] = [];
  if (typeof error === 'string' && error) facts.push(error);
  if (typeof suggestion === 'string' && suggestion) facts.push(`suggestion: ${suggestion}`);
  if (typeof content === 'string') {
    if (content) blocks.push(content);
  } else if (content !== undefined && content !== null) {
    fields.content = content;
  }
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue;
    if (typeof value === 'string' && value.includes('\n')) blocks.push(`${name}:\n${value}`);
    else facts.push(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
  return [facts.join('\n'), ...blocks].filter(Boolean).join('\n') || '(no output)';
}
