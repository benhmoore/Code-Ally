/**
 * Conversation Recovery — message filtering pipeline for session resume.
 *
 * When a session is interrupted mid-turn (e.g., crash, Ctrl+C during tool
 * execution), the saved messages can contain:
 *   - Assistant messages with tool_use blocks that never got results
 *   - Assistant messages with only thinking content (no user-visible output)
 *   - Whitespace-only assistant messages from interrupted streaming
 *
 * This module detects and cleans up these artifacts, then optionally injects
 * a continuation prompt so the model picks up where it left off.
 *
 * Follows the pattern from Claude Code's conversationRecovery.ts.
 */

import { Message } from '../types/index.js';
import { logger } from '../services/Logger.js';
import { createToolResultMessage } from '../llm/FunctionCalling.js';
import { INTERRUPTED_TOOL_RESULT } from '../config/constants.js';

export function indexToolBatches(messages: readonly Message[]) {
  // Scope each result to a preceding call occurrence. A global set of ids
  // lets an old result answer a later interrupted turn that reused the id.
  const pending = new Map<string, number>();
  const batches = new Map<number, Map<string, Message>>();
  let dropped = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant' && message.tool_calls?.length) {
      batches.set(index, new Map());
      for (const call of message.tool_calls) pending.set(call.id, index);
    }
    if (message.role !== 'tool') continue;
    const id = message.tool_call_id;
    const owner = id && pending.get(id);
    if (!id || typeof owner !== 'number') {
      dropped++;
      continue;
    }
    batches.get(owner)!.set(id, message);
    pending.delete(id);
  }

  return { pending, batches, dropped };
}

/**
 * Restore the tool_call/tool_result pairing invariant.
 *
 * Every id in an assistant `tool_calls` must have exactly one `role:'tool'`
 * message, and every tool message must belong to a preceding assistant call.
 * Providers reject message arrays that violate this, and several ordinary code
 * paths can break it — most commonly ephemeral read results, which are pruned at
 * end of turn while the assistant message that requested them survives.
 *
 * Unanswered calls are repaired by SYNTHESIS rather than by deleting the
 * assistant message: dropping it would rewrite earlier history and invalidate
 * the stable prompt prefix the agent deliberately engineers for KV-cache reuse.
 * A tool message with no parent is the one case where deletion is the only
 * option, since there is nothing to synthesize from.
 *
 * Pure and idempotent — running it twice changes nothing.
 */
export function reconcileToolCallPairs(messages: Message[]): Message[] {
  const { batches, dropped } = indexToolBatches(messages);
  const reconciled: Message[] = [];
  let synthesized = 0;
  for (const [index, msg] of messages.entries()) {
    if (msg.role === 'tool') continue;
    reconciled.push(msg);
    const batch = batches.get(index);
    if (!batch) continue;
    // Keep completion order within parallel batches. A steering message
    // between calls and results must never split the batch on the wire.
    for (const result of batch.values()) reconciled.push(result);
    for (const toolCall of msg.tool_calls!) {
      if (batch.has(toolCall.id)) continue;

      const syntheticResult = createToolResultMessage(
        toolCall.id,
        toolCall.function?.name ?? 'unknown',
        INTERRUPTED_TOOL_RESULT,
        true,
        'interrupted'
      );
      syntheticResult.metadata = {
        tool_status: { [toolCall.id]: 'error' },
        tool_result: {
          [toolCall.id]: {
            error: INTERRUPTED_TOOL_RESULT.error,
            error_type: INTERRUPTED_TOOL_RESULT.error_type,
          },
        },
      };
      syntheticResult.timestamp = Date.now();
      reconciled.push(syntheticResult);
      batch.set(toolCall.id, syntheticResult);
      synthesized++;
    }
  }

  if (synthesized || dropped) {
    logger.debug(
      `[CONVERSATION_RECOVERY] Reconciled tool call pairing: synthesized ${synthesized} missing result(s), dropped ${dropped} parentless result(s)`
    );
  }

  return reconciled;
}

/**
 * Move a candidate split index back to the nearest safe conversation boundary.
 *
 * A "split" at index `i` means `messages.slice(i)` is retained and
 * `messages.slice(0, i)` is handed off (summarized or dropped). Such a split is
 * only legal where it does not land between an assistant message carrying
 * `tool_calls` and that message's `role:'tool'` results: cutting there either
 * strands results whose parent call is gone (providers reject the array) or
 * strands a call whose results are gone.
 *
 * Since every tool result is preceded by the assistant message that requested
 * it, walking backwards past any leading `role:'tool'` message is sufficient —
 * the walk lands either on the parent assistant call itself (retaining call and
 * results together) or at index 0 (retaining everything, which discards
 * nothing and so cannot orphan anything).
 *
 * Total: any input, including out-of-range or negative candidates, yields an
 * index clamped to [0, messages.length].
 */
export function findSafeSplitIndex(messages: Message[], candidateIndex: number): number {
  if (messages.length === 0) return 0;

  let index = Math.min(Math.max(Math.floor(candidateIndex) || 0, 0), messages.length);

  while (index > 0 && index < messages.length && messages[index]?.role === 'tool') {
    index--;
  }

  return index;
}

/**
 * Filter out assistant messages that contain only thinking content
 * (no user-visible content or tool calls). These are artifacts from
 * interrupted reasoning.
 */
function filterOrphanedThinkingMessages(messages: Message[]): Message[] {
  return messages.filter(msg => {
    if (msg.role === 'assistant') {
      const hasContent = msg.content && msg.content.trim().length > 0;
      const hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;
      const hasThinking = msg.thinking && msg.thinking.trim().length > 0;

      // If it only has thinking but no content and no tool calls, filter it out
      if (hasThinking && !hasContent && !hasToolCalls) {
        logger.debug('[CONVERSATION_RECOVERY] Filtering thinking-only assistant message');
        return false;
      }
    }
    return true;
  });
}

/**
 * Filter out assistant messages that are whitespace-only.
 * These can appear when streaming was interrupted before meaningful content arrived.
 */
function filterWhitespaceOnlyAssistantMessages(messages: Message[]): Message[] {
  return messages.filter(msg => {
    if (msg.role === 'assistant') {
      const hasContent = msg.content && msg.content.trim().length > 0;
      const hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;
      const hasThinking = msg.thinking && msg.thinking.trim().length > 0;

      if (!hasContent && !hasToolCalls && !hasThinking) {
        logger.debug('[CONVERSATION_RECOVERY] Filtering whitespace-only assistant message');
        return false;
      }
    }
    return true;
  });
}

/**
 * Detect if the conversation was interrupted mid-turn.
 *
 * Returns:
 *   - 'interrupted_turn' — last assistant message has unresolved tool calls
 *   - 'interrupted_prompt' — last message is from user (model never responded)
 *   - null — conversation ended cleanly
 */
function detectTurnInterruption(
  messages: Message[]
): 'interrupted_turn' | 'interrupted_prompt' | null {
  if (messages.length === 0) return null;

  const last = messages[messages.length - 1];

  // If last message is user, the model never responded
  if (last?.role === 'user') {
    return 'interrupted_prompt';
  }

  // Call IDs can recur in later turns. Only trailing results can complete the final batch.
  const resolvedIds = new Set<string>();
  let index = messages.length - 1;
  while (messages[index]?.role === 'tool') {
    const id = messages[index--]?.tool_call_id;
    if (id) resolvedIds.add(id);
  }
  const batch = messages[index];
  if (batch?.role === 'assistant' && batch.tool_calls?.some(call => !resolvedIds.has(call.id))) {
    return 'interrupted_turn';
  }

  return null;
}

/**
 * Run the full conversation recovery pipeline on a set of messages.
 *
 * 1. Reconcile tool_call/tool_result pairing
 * 2. Filter orphaned thinking-only messages
 * 3. Filter whitespace-only assistant messages
 * 4. Optionally detect interruption state
 *
 * Returns the cleaned messages and the interruption state.
 */
export function recoverConversation(messages: Message[]): {
  messages: Message[];
  interruption: 'interrupted_turn' | 'interrupted_prompt' | null;
  changed: boolean;
} {
  // Detect interruption BEFORE filtering (so we can see the raw state)
  const interruption = detectTurnInterruption(messages);

  // Run filtering pipeline
  let cleaned = reconcileToolCallPairs(messages);
  cleaned = filterOrphanedThinkingMessages(cleaned);
  cleaned = filterWhitespaceOnlyAssistantMessages(cleaned);

  // Every unchanged stage preserves the original message object references.
  // Identity/order comparison therefore detects repairs without serializing the
  // complete conversation (including large tool outputs) a second time.
  const changed = cleaned.length !== messages.length
    || cleaned.some((message, index) => message !== messages[index]);

  const removed = messages.length - cleaned.length;
  if (removed > 0) {
    logger.info(`[CONVERSATION_RECOVERY] Removed ${removed} artifact message(s) during session resume`);
  }

  if (interruption) {
    logger.info(`[CONVERSATION_RECOVERY] Detected ${interruption} — model will be prompted to continue`);
  }

  return { messages: cleaned, interruption, changed };
}
