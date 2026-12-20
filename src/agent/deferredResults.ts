import type { Message } from '../types/index.js';
import type { ProviderCheckpointState } from './compaction/types.js';

/** Keep the durable transcript chronological. On the wire replace the pending
 * receipt only while the original tool pair is still in the active window
 * and the provider has not already accepted that receipt. Replaying a second
 * tool result for a closed call loses it during provider deduplication. */
export function attachDeferredResults(
  messages: readonly Message[],
  state?: ProviderCheckpointState,
): readonly Message[] {
  const covered = state && state.kind !== 'chat' ? new Set(state.coveredMessageIds) : undefined;
  const pending = new Map<string, number>();
  const output: Message[] = [];
  for (const message of messages) {
    const id = message.tool_call_id;
    if (message.role === 'tool' && id) {
      if (message.metadata?.tool_result?.[id]?.error_type === 'permission_pending'
          && !(message.id && covered?.has(message.id))) pending.set(id, output.length);
      else pending.delete(id);
    }
    if (message.metadata?.backgroundTaskResult && message.content.startsWith('Deferred tool result for ')) {
      const [callId] = Object.keys(message.metadata.tool_status ?? {});
      const index = callId && pending.get(callId);
      if (callId && typeof index === 'number') {
        const original = output[index]!;
        pending.delete(callId);
        output[index] = {
          ...message, role: 'tool', tool_call_id: callId, name: original.name,
          content: message.content.slice(message.content.indexOf('\n') + 1),
          is_error: message.metadata.tool_status?.[callId] !== 'success',
          metadata: { ...message.metadata, backgroundTaskResult: false },
        };
        continue;
      }
    }
    output.push(message);
  }
  return output;
}
