/** What a tool call is about, whatever draws it. */
import { basename } from 'node:path';
import type { ToolCallState } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { defaultSubtextFilePath, type BaseTool } from '@tools/BaseTool.js';
import { stripAnsi } from '@utils/terminalText.js';
import { isModelOnlyToolOutput } from '@utils/toolResultContent.js';
import { formatDisplayName, plural } from '@utils/format.js';
import { commandSummary, permissionDecisionText } from '../utils/permissionPresentation.js';
import { outcomeOf } from './outcome.js';

export interface DetailSettings {
  show_full_tool_output?: boolean;
}

/** Whether everything about a call is shown rather than its row alone. */
export const isOpen = (call: ToolCallState, settings?: DetailSettings): boolean =>
  settings?.show_full_tool_output === true || call.expanded === true || call.alwaysShowFullOutput === true;

/** An edit rejected before it touched the file. The model gets the reason and corrects its own arguments. */
export const isRejectedEdit = (call: ToolCallState): boolean =>
  call.status === 'error' && call.error_type === 'validation_error'
  && (call.toolName === 'apply-patch' || call.toolName === 'write') && !call.interjections?.length;

/** Undefined for a tool that is no longer installed, or without a registry as in tests. */
function toolOf(call: ToolCallState): BaseTool | undefined {
  try {
    return ServiceRegistry.getInstance().get('tool_manager')?.getTool(call.toolName);
  } catch {
    return undefined;
  }
}

const oneLine = (text: unknown): string => typeof text === 'string' ? stripAnsi(text).replace(/\s+/g, ' ').trim() : '';

export function callName(call: ToolCallState): string {
  if (call.mcp) return call.mcp.label;
  if (call.toolName === 'agent') return call.arguments?.read_only ? 'Read-only agent' : 'Agent';
  return toolOf(call)?.displayName || formatDisplayName(call.toolName);
}

/** What the call works on, in one line of any length. */
export function callTarget(call: ToolCallState): string {
  const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (call.mcp && call.status === 'success') return oneLine(call.mcp.summary);
  if (isAgentDelegationTool(call.toolName)) return oneLine(args.description || args.task_prompt || args.task);
  if (call.toolName === 'bash') {
    const summary = commandSummary(call.permissionDecision?.explanation);
    if (summary) return summary;
    // The reviewer may still explain the command in better words.
    if (call.status === 'pending' || call.status === 'validating') return '';
  }
  if (call.status === 'success' && call.diffPreview) {
    const { fileCount = 1, filePath } = call.diffPreview;
    return fileCount > 1 ? plural(fileCount, 'file') : basename(filePath);
  }
  return oneLine(call.target ?? toolOf(call)?.formatSubtext(args, call.result) ?? args.description);
}

/** The file whose name the target contains, so that it can be a link. */
export function callFile(call: ToolCallState): string | undefined {
  if (call.mcp || !call.arguments || typeof call.arguments !== 'object') return undefined;
  if (call.diffPreview) return (call.diffPreview.fileCount ?? 1) > 1 ? undefined : call.diffPreview.filePath;
  const tool = toolOf(call);
  return (tool ? tool.subtextFilePath(call.arguments) : defaultSubtextFilePath(call.arguments)) ?? undefined;
}

const MAX_PARAMETER_LENGTH = 200;

/** Arguments that the row does not already show, for users who asked to see them. */
export function callParameters(call: ToolCallState): string {
  const args = call.arguments;
  if (!args || typeof args !== 'object') return '';
  const shown = new Set(toolOf(call)?.getSubtextParameters() ?? ['description']);
  if (call.toolName === 'bash') shown.add('command');
  return Object.entries(args).filter(([name]) => !shown.has(name)).map(([name, value]) => {
    const text = JSON.stringify(value) ?? String(value);
    return `${name}: ${text.length > MAX_PARAMETER_LENGTH ? `${text.slice(0, MAX_PARAMETER_LENGTH - 1)}…` : text}`;
  }).join(', ');
}

/** Output written for the user. Reports and checkpoints are for the model. */
export const callOutput = (call: ToolCallState): string =>
  isModelOnlyToolOutput(call.toolName) ? '' : stripTrailing(call.mcp ? stripAnsi(call.output ?? '') : call.output ?? '');

/** Indentation of the first line means something, blank lines around the text do not. */
const stripTrailing = (text: string): string => text.replace(/^(?:[ \t]*\n)+/, '').trimEnd();

/** Everything a search should find a call by. */
export const callSearchText = (call: ToolCallState, settings?: DetailSettings): string => [
  outcomeOf(call).word, callName(call), callTarget(call), oneLine(call.arguments?.description), oneLine(call.arguments?.command),
  call.diffPreview?.filePath, call.mcp?.warning, call.error, call.task?.error, permissionDecisionText(call.permissionDecision),
  call.userCommand || isOpen(call, settings) ? callOutput(call) : '',
  ...isOpen(call, settings) ? [callParameters(call), call.arguments?.task_prompt, call.arguments?.task,
    call.diffPreview?.patch, call.diffPreview?.oldContent, call.diffPreview?.newContent] : [],
].filter(Boolean).join('\n');
