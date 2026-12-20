import { ActivityEventType } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { LLMResponse } from './ModelClient.js';

export function cacheTokens(details?: { cached_tokens?: number; cache_write_tokens?: number }) {
  return {
    ...(typeof details?.cached_tokens === 'number' ? { cacheReadTokens: details.cached_tokens } : {}),
    ...(typeof details?.cache_write_tokens === 'number' ? { cacheWriteTokens: details.cache_write_tokens } : {}),
  };
}

/** Compatible endpoints report inclusive input counts. Never guess their prices. */
export function emitOpenAIUsage(
  stream: ActivityStream | undefined, id: string, parentId: string | undefined,
  provider: string, model: string, usage: LLMResponse['usage'],
): void {
  if (!usage || (usage.promptTokens === undefined && usage.completionTokens === undefined)) return;
  stream?.emit({
    id, parentId, type: ActivityEventType.MODEL_USAGE, timestamp: Date.now(),
    data: {
      provider, model, inputTokens: usage.promptTokens ?? 0, outputTokens: usage.completionTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
    },
  });
}
