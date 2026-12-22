import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { computeUsageCost } from '../../llm/anthropicPricing.js';
import { openAICost } from '../../llm/openAIUsage.js';
import type { Config } from '../../types/index.js';
import { ModelPriceService, parsePriceList, PRICE_LIST_URL } from '../ModelPriceService.js';

const DAY = 24 * 60 * 60 * 1000;
const claude = {
  litellm_provider: 'anthropic', input_cost_per_token: 3e-6, output_cost_per_token: 15e-6,
  cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, cache_creation_input_token_cost_above_1hr: 6e-6,
};
const list = {
  sample_spec: { litellm_provider: 'one of ...' },
  'claude-next': claude,
  'claude-incomplete': { ...claude, cache_read_input_token_cost: undefined },
  'gpt-next': {
    litellm_provider: 'openai', input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, cache_read_input_token_cost: 2e-7,
    input_cost_per_token_above_272k_tokens: 4e-6, output_cost_per_token_above_272k_tokens: 12e-6,
    cache_read_input_token_cost_above_272k_tokens: 4e-7, input_cost_per_token_above_272k_tokens_batches: 1e-6,
  },
  'azure/gpt-next': { litellm_provider: 'azure', input_cost_per_token: 1, output_cost_per_token: 1 },
};
const million = { input_tokens: 1_000_000 };
const anthropic: Config = { ...DEFAULT_CONFIG, provider: 'anthropic', endpoint: 'https://api.anthropic.com' };
const local: Config = { ...DEFAULT_CONFIG, provider: 'ollama' };

let dir: string;
let file: string;
let service: ModelPriceService;
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(list));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-prices-'));
  file = join(dir, 'model-prices.json');
  service = new ModelPriceService(file);
  fetchMock.mockReset().mockImplementation(async () => Response.json(list));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(async () => {
  await service.cleanup();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it('downloads once, prices new models and reuses the saved copy', async () => {
  expect(computeUsageCost('claude-next', million)).toBeUndefined();
  await service.configure(anthropic);
  await service.configure(anthropic);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]![0]).toBe(PRICE_LIST_URL);
  expect(computeUsageCost('claude-next-20270101', million)?.costUsd).toBeCloseTo(3);
  await service.cleanup();
  expect(computeUsageCost('claude-next', million)).toBeUndefined();

  service = new ModelPriceService(file);
  await service.configure(anthropic);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(computeUsageCost('claude-next', million)?.costUsd).toBeCloseTo(3);
});

const connection = (provider: 'anthropic' | 'openai-compat', disabled = false) => ({
  primary: 'local', allyFallbacks: [], serviceFallbacks: [],
  others: [{ name: 'other', provider, endpoint: 'http://other', api_key: null, disabled }],
});
it.each<[string, Config, number]>([
  ['Anthropic', anthropic, 1],
  ['OpenAI Responses', { ...DEFAULT_CONFIG, provider: 'openai-responses' }, 1],
  ['a secondary Anthropic connection', { ...local, model_connections: connection('anthropic') }, 1],
  ['a disabled Anthropic connection', { ...local, model_connections: connection('anthropic', true) }, 0],
  ['an OpenAI-compatible server', { ...local, model_connections: connection('openai-compat') }, 0],
  ['Ollama', local, 0],
  ['the setting turned off', { ...anthropic, refresh_model_prices: false }, 0],
])('contacts the price list only when needed: %s', async (_name, config, requests) => {
  await service.configure(config);
  expect(fetchMock).toHaveBeenCalledTimes(requests);
});

it('drops downloaded prices when turned off and resumes when turned on', async () => {
  await service.configure(anthropic);
  await service.configure({ ...anthropic, refresh_model_prices: false });
  expect(computeUsageCost('claude-next', million)).toBeUndefined();
  await service.configure(anthropic);
  expect(computeUsageCost('claude-next', million)).toBeDefined();
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('keeps an old copy when the refresh fails and replaces it when it succeeds', async () => {
  const prices = parsePriceList({ ...list, 'claude-next': { ...claude, input_cost_per_token: 9e-6 } });
  await writeFile(file, JSON.stringify({ version: 1, fetchedAt: Date.now() - 2 * DAY, prices }));
  fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
  await service.configure(anthropic);
  expect(computeUsageCost('claude-next', million)?.costUsd).toBeCloseTo(9);
  await service.cleanup();
  await service.configure(anthropic);
  expect(computeUsageCost('claude-next', million)?.costUsd).toBeCloseTo(3);
  expect(Date.now() - JSON.parse(await readFile(file, 'utf8')).fetchedAt).toBeLessThan(DAY);
});

it.each(['not json', '{}', JSON.stringify({ version: 1, fetchedAt: 1 })])('replaces a damaged copy: %s', async content => {
  await writeFile(file, content);
  await service.configure(anthropic);
  expect(computeUsageCost('claude-next', million)).toBeDefined();
});

it('falls back to built-in prices when offline or the list is unrecognized', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  await service.configure(anthropic);
  expect(computeUsageCost('claude-opus-5-6', million)?.costUsd).toBeCloseTo(4);
  expect(() => parsePriceList({ error: 'moved' })).toThrow('Unrecognized price list');
});

it('cancels a download in progress on shutdown', async () => {
  let signal: AbortSignal | null | undefined;
  fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    signal = init?.signal;
    signal!.addEventListener('abort', () => reject(signal!.reason));
  }));
  const pending = service.configure(anthropic);
  await vi.waitFor(() => expect(signal).toBeDefined());
  await service.cleanup();
  await pending;
  expect(signal!.aborted).toBe(true);
  expect(computeUsageCost('claude-next', million)).toBeUndefined();
});

it('skips incomplete entries and other providers', () => {
  const prices = parsePriceList(list);
  expect(Object.keys(prices.anthropic)).toEqual(['claude-next']);
  expect(Object.keys(prices['openai-responses'])).toEqual(['gpt-next']);
});

it('prices OpenAI cached input, long prompts and standard-tier requests only', async () => {
  const usage = { promptTokens: 100_000, completionTokens: 1_000, cacheReadTokens: 60_000 };
  expect(openAICost('gpt-next', usage)).toBeUndefined();
  await service.configure(anthropic);
  const cost = openAICost('gpt-next-2027-01-01', usage, 'default');
  expect(cost?.costUsd).toBeCloseTo((40_000 * 2 + 60_000 * 0.2 + 1_000 * 8) / 1e6);
  expect(cost?.cacheSavingsUsd).toBeCloseTo((60_000 * 1.8) / 1e6);
  expect(openAICost('gpt-next', { promptTokens: 300_000, completionTokens: 1_000 })?.costUsd)
    .toBeCloseTo((300_000 * 4 + 1_000 * 12) / 1e6);
  expect(openAICost('gpt-next', usage, 'priority')).toBeUndefined();
  expect(openAICost('unlisted', usage)).toBeUndefined();
});
