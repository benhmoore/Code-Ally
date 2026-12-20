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
