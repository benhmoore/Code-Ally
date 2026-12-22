/**
 * What a tool call shows: its children, output, errors and diff.
 *
 * Child visibility follows the tool's collapse state. Raw results require
 * explicit expansion, full-output mode, or a tool that always shows its answer.
 */

import type { ToolCallState } from '@shared/index.js';

export interface ToolVisibility {
  /** Children, output, errors and the diff are hidden. */
  collapsed: boolean;
  /** Raw output text is visible. */
  showOutput: boolean;
  /** Output is shown without truncation. */
  fullOutput: boolean;
  /** Nested tool calls and notices are shown. */
  showChildren: boolean;
}

export interface ToolVisibilityConfig {
  show_full_tool_output?: boolean;
}

/** Whether the call is open: the user's choice when made, else the tool's default. */
export function isToolCallExpanded(toolCall: Pick<ToolCallState, 'expanded' | 'collapsed'>): boolean {
  return toolCall.expanded ?? !toolCall.collapsed;
}

/**
 * An edit rejected before it touched the file. The model gets the reason and
 * corrects its own arguments, so the user only needs it when inspecting details.
 */
export function isRejectedEdit(toolCall: ToolCallState): boolean {
  return toolCall.status === 'error' &&
    toolCall.error_type === 'validation_error' &&
    (toolCall.toolName === 'apply-patch' || toolCall.toolName === 'write') &&
    !toolCall.interjections?.length;
}

export function resolveToolVisibility(toolCall: ToolCallState, config?: ToolVisibilityConfig): ToolVisibility {
  const full = config?.show_full_tool_output === true;
  const collapsed = !isToolCallExpanded(toolCall);
  const fullOutput = full || toolCall.expanded === true || toolCall.alwaysShowFullOutput === true;

  return {
    collapsed,
    showOutput: !collapsed && fullOutput,
    fullOutput,
    showChildren: full || !collapsed,
  };
}
