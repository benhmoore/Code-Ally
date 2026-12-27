import { ActivityEventType } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { LLMResponse } from './ModelClient.js';

/** Input counts are inclusive of cached tokens. A cost is reported only when the caller priced the usage. */
export function emitModelUsage(
  stream: ActivityStream | undefined, id: string, parentId: string | undefined,
  provider: string, model: string, usage: LLMResponse['usage'],
): void {
  if (!usage || (usage.promptTokens === undefined && usage.completionTokens === undefined)) return;
  stream?.emit({
    id, parentId, type: ActivityEventType.MODEL_USAGE, timestamp: Date.now(),
    data: {
      provider, model, inputTokens: usage.promptTokens ?? 0, outputTokens: usage.completionTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
      ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd, cacheSavingsUsd: usage.cacheSavingsUsd } : {}),
    },
  });
}
