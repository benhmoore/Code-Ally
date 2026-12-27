import type { LLMResponse } from './ModelClient.js';
import { downloadedPrice, tokenCost, type UsageCost } from './modelPricing.js';

export function cacheTokens(details?: { cached_tokens?: number; cache_write_tokens?: number }) {
  return {
    ...(typeof details?.cached_tokens === 'number' ? { cacheReadTokens: details.cached_tokens } : {}),
    ...(typeof details?.cache_write_tokens === 'number' ? { cacheWriteTokens: details.cache_write_tokens } : {}),
  };
}

/**
 * Cost of an OpenAI Responses request at list price, or undefined when the
 * model is unlisted or ran on a service tier with its own rates.
 */
export function openAICost(model: string, usage: LLMResponse['usage'], serviceTier?: string | null): UsageCost | undefined {
  if (usage?.promptTokens === undefined || usage.completionTokens === undefined) return undefined;
  if (serviceTier && serviceTier !== 'default') return undefined;
  const price = downloadedPrice('openai-responses', model, usage.promptTokens);
  if (!price) return undefined;
  const { cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
  return tokenCost(price, {
    inputTokens: Math.max(0, usage.promptTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens: usage.completionTokens,
    cacheReadTokens,
    cacheWrite5mTokens: cacheWriteTokens,
    cacheWrite1hTokens: 0,
  });
}
