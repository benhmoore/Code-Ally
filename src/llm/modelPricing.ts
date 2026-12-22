/**
 * Price types, cost arithmetic and the downloaded price list, shared by the
 * transports that report a cost. The list is installed by ModelPriceService;
 * without one, only a transport's built-in prices apply.
 */
import type { ModelProvider } from '../config/providers.js';

/** Providers whose usage can be priced. */
export const PRICED_PROVIDERS = ['anthropic', 'openai-responses'] as const satisfies readonly ModelProvider[];
export type PricedProvider = (typeof PRICED_PROVIDERS)[number];

/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface PriceEntry {
  base: ModelPrice;
  /** Rates for the whole request once its prompt exceeds a size, ascending. */
  tiers: { abovePromptTokens: number; price: ModelPrice }[];
}

export type PriceCatalog = Record<PricedProvider, Record<string, PriceEntry>>;

export interface BilledTokens {
  /** Prompt tokens neither read from nor written to a cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

export interface UsageCost {
  costUsd: number;
  cacheSavingsUsd: number;
}

let downloaded: PriceCatalog | undefined;

export function setDownloadedPrices(catalog: PriceCatalog | undefined): void {
  downloaded = catalog;
}

const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/** A dated snapshot costs the same as the model it is a snapshot of. */
export function withoutSnapshot(model: string): string {
  return model.replace(SNAPSHOT_SUFFIX, '');
}

/** Downloaded price for an exact model ID or its dated snapshot. */
export function downloadedPrice(
  provider: PricedProvider,
  model: string,
  promptTokens: number,
): ModelPrice | undefined {
  const prices = downloaded?.[provider];
  const id = prices && [model, withoutSnapshot(model)].find(name => Object.hasOwn(prices, name));
  if (!id) return undefined;
  const { base, tiers } = prices[id]!;
  return tiers.filter(tier => promptTokens > tier.abovePromptTokens).at(-1)?.price ?? base;
}

/** Cost of one billed call, and what caching saved versus plain input pricing. */
export function tokenCost(price: ModelPrice, tokens: BilledTokens): UsageCost {
  return {
    costUsd: (
      tokens.inputTokens * price.input
      + tokens.outputTokens * price.output
      + tokens.cacheReadTokens * price.cacheRead
      + tokens.cacheWrite5mTokens * price.cacheWrite5m
      + tokens.cacheWrite1hTokens * price.cacheWrite1h
    ) / 1e6,
    cacheSavingsUsd: (
      tokens.cacheReadTokens * (price.input - price.cacheRead)
      - tokens.cacheWrite5mTokens * (price.cacheWrite5m - price.input)
      - tokens.cacheWrite1hTokens * (price.cacheWrite1h - price.input)
    ) / 1e6,
  };
}
