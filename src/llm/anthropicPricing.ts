/**
 * Anthropic list prices and per-request cost accounting.
 *
 * Costs are derived from the response's `usage` rather than estimated up front,
 * so every billed iteration (compaction, server-side fallback attempts) is
 * counted exactly once at the price of the model that served it.
 */

/** USD per million tokens. */
interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Cache prices follow the 0.1x read / 1.25x 5-minute write / 2x 1-hour write multipliers. */
function derivedPrice(input: number, output: number): ModelPrice {
  return {
    input,
    output,
    cacheRead: input * 0.1,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2,
  };
}

const PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  'claude-mythos-5': { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
};

/** Haiku 5.5 moves to a higher rate tier once a single prompt exceeds this many tokens. */
const HAIKU_5_5_TIER_PROMPT_TOKENS = 100_000;
const HAIKU_5_5_SHORT = derivedPrice(0.1, 0.5);
const HAIKU_5_5_LONG = derivedPrice(0.5, 2.5);

const SNAPSHOT_SUFFIX = /-\d{8}$/;

/**
 * Prices for a model id. Only exact ids and their `-YYYYMMDD` snapshots match, so
 * an unrecognized sibling is reported as unpriced rather than billed at a neighbour's rate.
 */
function priceFor(model: string, promptTokens: number): ModelPrice | undefined {
  const id = model.replace(SNAPSHOT_SUFFIX, '');
  if (id === 'claude-haiku-5-5') {
    return promptTokens > HAIKU_5_5_TIER_PROMPT_TOKENS ? HAIKU_5_5_LONG : HAIKU_5_5_SHORT;
  }
  return PRICES[id];
}

/** Token counts of one billed model call. */
export interface UsageIteration {
  type: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

interface CacheCreationLike {
  ephemeral_5m_input_tokens?: number | null;
  ephemeral_1h_input_tokens?: number | null;
}

interface UsageEntryLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: CacheCreationLike | null;
}

/** Structural subset of the SDK's `BetaUsage`, so pure callers need not build full responses. */
export interface AnthropicUsageLike extends UsageEntryLike {
  iterations?: Array<UsageEntryLike & { type: string; model?: string | null }> | null;
}

function toIteration(type: string, model: string, entry: UsageEntryLike): UsageIteration {
  const creation = entry.cache_creation;
  const written = entry.cache_creation_input_tokens ?? 0;
  // Without the per-TTL breakdown every written token was billed at the default 5-minute rate.
  const write1h = creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m = creation ? (creation.ephemeral_5m_input_tokens ?? 0) : written;
  return {
    type,
    model,
    inputTokens: entry.input_tokens ?? 0,
    outputTokens: entry.output_tokens ?? 0,
    cacheReadTokens: entry.cache_read_input_tokens ?? 0,
    cacheWrite5mTokens: write5m,
    cacheWrite1hTokens: write1h,
  };
}

/**
 * Every billed call behind a response. `usage.iterations`, when present, is the
 * complete list (the top-level counters exclude compaction passes); otherwise the
 * top-level counters describe the single call. Iterations that do not name a model
 * ran on the response's model.
 */
export function usageIterations(responseModel: string, usage: AnthropicUsageLike): UsageIteration[] {
  if (usage.iterations?.length) {
    return usage.iterations.map(entry => toIteration(entry.type, entry.model ?? responseModel, entry));
  }
  return [toIteration('message', responseModel, usage)];
}

/** Iterations whose output the conversation actually consumed, as opposed to compaction passes. */
export function isConversationIteration(iteration: UsageIteration): boolean {
  return iteration.type === 'message' || iteration.type === 'fallback_message';
}

export interface UsageCost {
  costUsd: number;
  cacheSavingsUsd: number;
}

/**
 * Billed cost and prompt-caching savings of a response, or undefined when any
 * iteration ran on a model without a known price (a partial sum would understate spend).
 */
export function computeUsageCost(
  responseModel: string,
  usage: AnthropicUsageLike,
): UsageCost | undefined {
  let cost = 0;
  let savings = 0;
  for (const iteration of usageIterations(responseModel, usage)) {
    const prompt = iteration.inputTokens + iteration.cacheReadTokens
      + iteration.cacheWrite5mTokens + iteration.cacheWrite1hTokens;
    const price = priceFor(iteration.model, prompt);
    if (!price) return undefined;
    cost += (
      iteration.inputTokens * price.input
      + iteration.outputTokens * price.output
      + iteration.cacheReadTokens * price.cacheRead
      + iteration.cacheWrite5mTokens * price.cacheWrite5m
      + iteration.cacheWrite1hTokens * price.cacheWrite1h
    ) / 1e6;
    savings += (
      iteration.cacheReadTokens * (price.input - price.cacheRead)
      - iteration.cacheWrite5mTokens * (price.cacheWrite5m - price.input)
      - iteration.cacheWrite1hTokens * (price.cacheWrite1h - price.input)
    ) / 1e6;
  }
  return { costUsd: cost, cacheSavingsUsd: savings };
}
