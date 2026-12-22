/**
 * Keeps a local copy of public Anthropic and OpenAI list prices.
 *
 * Active only while an enabled connection uses one of those providers and
 * `refresh_model_prices` is on. The request is an anonymous GET of a public
 * file. Failures are harmless: the previous copy or built-in prices apply.
 */
import { promises as fs } from 'node:fs';
import { MODEL_PRICES_FILE } from '../config/paths.js';
import { connections } from '../config/modelConnections.js';
import {
  PRICED_PROVIDERS,
  setDownloadedPrices,
  type ModelPrice,
  type PriceCatalog,
  type PricedProvider,
  type PriceEntry,
} from '../llm/modelPricing.js';
import type { Config, IService } from '../types/index.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { formatError } from '../utils/errorUtils.js';
import { logger } from './Logger.js';

export const PRICE_LIST_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const CACHE_VERSION = 1;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

/** How the price list names each provider. */
const LISTED_PROVIDERS: Record<PricedProvider, string> = { anthropic: 'anthropic', 'openai-responses': 'openai' };

interface PriceCache {
  version: typeof CACHE_VERSION;
  fetchedAt: number;
  prices: PriceCatalog;
}

export class ModelPriceService implements IService {
  private lifetime?: AbortController;
  private timer?: NodeJS.Timeout;
  private fetchedAt = -Infinity;

  constructor(private readonly filePath: string = MODEL_PRICES_FILE) {}

  async initialize(): Promise<void> {}

  async cleanup(): Promise<void> {
    this.stop();
  }

  /** Start or stop to match the config. Resolves once the first refresh settles; never rejects. */
  async configure(config: Config): Promise<void> {
    if (!config.refresh_model_prices || !usesPricedProvider(config)) return this.stop();
    if (this.lifetime) return;
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    this.timer = setInterval(() => void this.refresh(signal), CHECK_INTERVAL_MS);
    this.timer.unref();
    await this.refresh(signal);
  }

  private stop(): void {
    this.lifetime?.abort();
    this.lifetime = undefined;
    clearInterval(this.timer);
    this.fetchedAt = -Infinity;
    setDownloadedPrices(undefined);
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    if (isFresh(this.fetchedAt)) return;
    try {
      const cached = await this.readCache();
      if (signal.aborted) return;
      if (cached) this.install(cached);
      if (isFresh(this.fetchedAt)) return;

      const response = await fetch(PRICE_LIST_URL, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const prices = parsePriceList(await response.json());
      if (signal.aborted) return;
      const latest: PriceCache = { version: CACHE_VERSION, fetchedAt: Date.now(), prices };
      this.install(latest);
      await atomicWriteFile(this.filePath, JSON.stringify(latest));
    } catch (error) {
      if (!signal.aborted) logger.debug(`[MODEL_PRICES] Refresh failed: ${formatError(error)}`);
    }
  }

  private install(cache: PriceCache): void {
    this.fetchedAt = cache.fetchedAt;
    setDownloadedPrices(cache.prices);
  }

  private async readCache(): Promise<PriceCache | undefined> {
    try {
      const cache = JSON.parse(await fs.readFile(this.filePath, 'utf-8')) as Partial<PriceCache> | null;
      const valid = cache?.version === CACHE_VERSION && typeof cache.fetchedAt === 'number'
        && PRICED_PROVIDERS.every(provider => cache.prices?.[provider]);
      return valid ? cache as PriceCache : undefined;
    } catch {
      return undefined; // Missing or damaged: download it again
    }
  }
}

function isFresh(fetchedAt: number): boolean {
  const age = Date.now() - fetchedAt;
  return age >= 0 && age < MAX_AGE_MS;
}

function usesPricedProvider(config: Config): boolean {
  return connections(config).some(entry =>
    !entry.disabled && (PRICED_PROVIDERS as readonly string[]).includes(entry.provider));
}

/** Extract priced models from the LiteLLM list. Throws when none are usable. */
export function parsePriceList(list: unknown): PriceCatalog {
  const models = Object.entries((list ?? {}) as Record<string, Record<string, unknown> | null>);
  const pricesFor = (provider: PricedProvider) => Object.fromEntries(
    models.flatMap(([name, model]): [string, PriceEntry][] => {
      if (model?.litellm_provider !== LISTED_PROVIDERS[provider]) return [];
      const entry = parseEntry(provider, model);
      return entry ? [[name, entry]] : [];
    }));
  const catalog: PriceCatalog = { anthropic: pricesFor('anthropic'), 'openai-responses': pricesFor('openai-responses') };
  if (!PRICED_PROVIDERS.every(provider => Object.keys(catalog[provider]).length))
    throw new Error('Unrecognized price list');
  return catalog;
}

function parseEntry(provider: PricedProvider, model: Record<string, unknown>): PriceEntry | undefined {
  const base = parsePrice(provider, model, '');
  if (!base) return undefined;
  const tiers: PriceEntry['tiers'] = [];
  for (const key of Object.keys(model)) {
    const thousands = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1];
    if (!thousands) continue;
    const price = parsePrice(provider, model, `_above_${thousands}k_tokens`);
    if (!price) return undefined; // Half a tier would misprice long prompts
    tiers.push({ abovePromptTokens: Number(thousands) * 1000, price });
  }
  return { base, tiers: tiers.sort((a, b) => a.abovePromptTokens - b.abovePromptTokens) };
}

function parsePrice(provider: PricedProvider, model: Record<string, unknown>, suffix: string): ModelPrice | undefined {
  // Listed per token; prices here are per million. Rounding drops float noise.
  const read = (key: string): number | undefined => {
    const value = model[key + suffix];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Number((value * 1e6).toPrecision(12)) : undefined;
  };
  const input = read('input_cost_per_token');
  const output = read('output_cost_per_token');
  if (!input || !output) return undefined;
  // OpenAI bills cached tokens as ordinary input where it lists no cache rate.
  const unlisted = provider === 'openai-responses' ? input : undefined;
  const cacheRead = read('cache_read_input_token_cost') ?? unlisted;
  const cacheWrite5m = read('cache_creation_input_token_cost') ?? unlisted;
  const cacheWrite1h = read('cache_creation_input_token_cost_above_1hr')
    ?? (provider === 'openai-responses' ? cacheWrite5m : undefined);
  if (cacheRead === undefined || cacheWrite5m === undefined || cacheWrite1h === undefined) return undefined;
  return { input, output, cacheRead, cacheWrite5m, cacheWrite1h };
}
