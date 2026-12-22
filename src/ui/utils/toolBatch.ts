import type { Message, ToolCallTreeNode } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';

/** Calls requested together by the agent, shown as one progress row until all finish. */
export interface ToolBatch {
  id: string;
  calls: ToolCallTreeNode[];
}

const MAX_BAR_CELLS = 24;
const MAX_CELLS_PER_CALL = 3;

/** The latest group of tool calls, while at least one of them still has work to do. */
export function findActiveBatch(messages: readonly Message[], calls: readonly ToolCallTreeNode[]): ToolBatch | undefined {
  const request = messages.findLast(message => message.role === 'assistant' && message.tool_calls?.length);
  if (!request?.tool_calls || request.tool_calls.length < 2) return undefined;
  const byId = new Map(calls.map(call => [call.id, call]));
  const members = request.tool_calls.flatMap(({ id }) => {
    const call = byId.get(id);
    return call && !call.expanded && call.status !== 'awaiting_user' && !isAgentDelegationTool(call.toolName) ? [call] : [];
  });
  if (members.length < 2 || members.every(call => isFinishedToolStatus(call.status))) return undefined;
  return { id: `batch-${request.tool_calls[0]!.id}`, calls: members };
}

/** Whether an unfinished call has details to show that the progress row cannot. */
export function needsOwnRow(call: ToolCallTreeNode): boolean {
  return !!(call.diffPreview || call.interjections?.length || call.children?.length
    || call.isLinkedPlugin || call.alwaysShowFullOutput);
}

/** Bar cells in fill order: finished calls, then executing, then queued. The bar widens with the batch. */
export function batchCells(calls: readonly ToolCallTreeNode[], width: number): ToolCallTreeNode[] {
  const rank = (call: ToolCallTreeNode) => isFinishedToolStatus(call.status) ? 0 : call.status === 'executing' ? 1 : 2;
  const ordered = [...calls].sort((a, b) => rank(a) - rank(b));
  const limit = Math.max(1, Math.min(MAX_BAR_CELLS, Math.floor(width / 3)));
  const perCall = Math.min(MAX_CELLS_PER_CALL, Math.floor(limit / ordered.length));
  const count = perCall > 0 ? ordered.length * perCall : limit;
  return Array.from({ length: count }, (_, index) => ordered[Math.floor(index * ordered.length / count)]!);
}
