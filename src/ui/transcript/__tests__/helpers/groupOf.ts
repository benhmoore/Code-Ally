import type { ToolCallTreeNode } from '@shared/index.js';
import { groupCalls, type CallGroup } from '../../groups.js';

/** The one group that these calls fold into. A single call stays a call, so it takes two. */
export function groupOf(calls: ToolCallTreeNode[]): CallGroup {
  const entries = groupCalls(calls.map(call => ({ type: 'call' as const, call, timestamp: call.startTime })));
  const [entry] = entries;
  if (entries.length !== 1 || !entry || !('group' in entry)) throw new Error('Expected one group');
  return entry.group;
}
