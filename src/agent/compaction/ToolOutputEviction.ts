import type { Message } from '../../types/index.js';
import {
  compactCompletedToolCall,
  extractSourceOutline,
  toolCallHasCompactablePayload,
} from './ToolCallArgumentCompaction.js';
import type { ToolArgumentCompactionPolicy } from '../../tools/BaseTool.js';
import { resolveDisplayContent } from '../../utils/toolResultContent.js';

/**
 * First-line context reclaim: replace the payloads of stale, bulky, successful
 * tool results with short stubs, in the active window only.
 *
 * On small context windows (16–32k) the dominant context cost is tool output —
 * whole-file reads, listings, search results — which is exactly the content
 * that is cheapest to recover: the tool can simply be re-run. Evicting it in
 * place keeps the conversation's shape (the model still sees that the call
 * happened and succeeded) without spending a checkpoint generation, and leaves
 * the recent working set intact. Full checkpoint compaction remains the
 * fallback for when non-evictable content accumulates.
 *
 * Never evicted: error results (the error text is the signal), small results,
 * the most recent results (the model's working set), ephemeral messages
 * (they have their own lifecycle), and checkpoint messages.
 */

/** Results at or above this estimated size are worth evicting. */
const MIN_EVICTABLE_TOKENS = 256;
/** The newest tool results are the model's working set; never evict them. */
const PROTECTED_RECENT_RESULTS = 2;

/**
 * Completed source mutations often cost more in their tool-call arguments than
 * in their results: a `write` call repeats the complete file in the assistant
 * message, while its result is only "created file". Once an older mutation has
 * succeeded, the repository and durable transcript are the canonical copies.
 * Keep paths and a small structural outline in the active window, not another
 * full source-file copy.
 */
const MIN_EVICTABLE_ARGUMENT_TOKENS = 256;

export interface EvictionResult {
  /** New active-window array; shares unchanged message objects with the input. */
  messages: Message[];
  evictedCount: number;
  /** Estimated tokens reclaimed. */
  reclaimedTokens: number;
}

function evictionStub(message: Message, estimatedTokens: number): string {
  const callIdLine = message.content.match(/^\[Tool Call ID:[^\]]*\]/)?.[0];
  const toolName = message.name || 'tool';
  const notice = `[Tool output evicted to reclaim context: ~${estimatedTokens}-token ${toolName} result. `
    + 'The operation succeeded and you saw this output when it ran, so notes and edits you based on it were not invented. '
    + 'Re-run the tool only if you need the text again.]';
  const lines = [callIdLine, notice];
  if (toolName === 'read') {
    // Retain only declarations actually visible in the original numbered read.
    const payload = message.tool_call_id && resolveDisplayContent(message.metadata?.tool_result?.[message.tool_call_id]);
    if (payload) {
      const source = payload.split('\n').filter(line => /^ *\d+\t/.test(line))
        .map(line => line.slice(line.indexOf('\t') + 1)).join('\n');
      const outline = extractSourceOutline(source);
      if (outline) lines.push('Earlier read (partial outline, may be stale): ' + outline);
    }
  }
  return lines.filter(Boolean).join('\n');
}

export function evictStaleToolOutputs(
  messages: readonly Message[],
  estimateMessageTokens: (message: Message) => number,
  argumentPolicyFor: (toolName: string) => ToolArgumentCompactionPolicy | undefined = () => undefined,
  contextWindow = 32768,
  reclaimTarget = Infinity,
): EvictionResult {
  const candidates: { index: number; savings: number }[] = [];
  const recentLimit = Math.min(64, Math.max(8, Math.floor(contextWindow / 4096)));
  const modestSize = Math.min(4096, Math.max(1024, Math.floor(contextWindow / 32)));
  const successfulOldCallIds = new Set<string>();
  let recentResultsSeen = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'tool') continue;
    if (message.metadata?.ephemeral || message.metadata?.isConversationCheckpoint) continue;
    recentResultsSeen++;
    if (recentResultsSeen <= PROTECTED_RECENT_RESULTS) continue;
    if (message.is_error || message.metadata?.isError) continue;
    const receipt = message.tool_call_id ? message.metadata?.tool_result?.[message.tool_call_id] : undefined;
    if (receipt?.error_type) continue;
    if (message.tool_call_id) successfulOldCallIds.add(message.tool_call_id);
    // A successful mutation can shed its source arguments while retaining
    // the diagnostics needed to repair it.
    if (message.metadata?.contentEvicted || receipt?.file_check?.passed === false) continue;
    const size = estimateMessageTokens(message);
    if (size < MIN_EVICTABLE_TOKENS) continue;
    // Keep modest observations across several parallel batches. Mutation
    // receipts remain cheap to reconstruct from their argument summaries.
    if (recentResultsSeen <= recentLimit && size < modestSize && !['write', 'apply-patch', 'edit'].includes(message.name ?? '')) continue;
    const stub = { ...message, content: evictionStub(message, size) };
    const savings = size - estimateMessageTokens(stub);
    if (savings > 0) candidates.push({ index, savings });
  }
  // Reclaim the largest results first, oldest first on ties. Stop once
  // the caller's target includes enough headroom for the next batch.
  const evictable = new Set<number>();
  let reclaimed = 0;
  for (const { index, savings } of candidates.sort((a, b) => b.savings - a.savings || a.index - b.index)) {
    if (reclaimed >= reclaimTarget) break;
    evictable.add(index);
    reclaimed += savings;
  }
  let evictedCount = evictable.size;
  const summaries = new Map<string, string>();
  const compactedCalls = messages.map((message) => {
    if (message.role !== 'assistant' || !message.tool_calls?.some(call =>
      successfulOldCallIds.has(call.id)
      && toolCallHasCompactablePayload(call, argumentPolicyFor(call.function.name)))) return message;
    const before = estimateMessageTokens(message);
    if (before < MIN_EVICTABLE_ARGUMENT_TOKENS) return message;
    const compacted: Message = {
      ...message,
      tool_calls: message.tool_calls.map(call => {
        const policy = argumentPolicyFor(call.function.name);
        if (!successfulOldCallIds.has(call.id) || !toolCallHasCompactablePayload(call, policy)) return call;
        const compacted = compactCompletedToolCall(call, policy!);
        summaries.set(call.id, compacted.summary);
        return compacted.call;
      }),
      metadata: { ...message.metadata, toolArgumentsEvicted: true },
    };
    evictedCount++;
    return compacted;
  });

  const replaced = compactedCalls.map((message, index) => {
    const newSummary = message.tool_call_id ? summaries.get(message.tool_call_id) : undefined;
    const evicted = evictable.has(index);
    if (!evicted && !newSummary) return message;
    const summary = newSummary ?? message.metadata?.toolArgumentSummary;
    const content = evicted ? evictionStub(message, estimateMessageTokens(message)) : message.content;
    return {
      ...message,
      content: summary ? `${content}\n\n${summary}` : content,
      metadata: {
        ...message.metadata,
        ...(evicted ? { contentEvicted: true } : {}),
        ...(summary ? { toolArgumentSummary: summary } : {}),
      },
    };
  });
  // Include explanatory result text in the savings, not just removed payloads.
  const reclaimedTokens = messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
    - replaced.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  if (reclaimedTokens <= 0) return { messages: [...messages], evictedCount: 0, reclaimedTokens: 0 };
  return { messages: replaced, evictedCount, reclaimedTokens };
}
