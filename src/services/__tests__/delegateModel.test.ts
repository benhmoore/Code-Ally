import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { route } from '../../config/modelConnections.js';
import type { Config } from '../../types/index.js';
import { resolveDelegateModel } from '../delegateModel.js';

const config: Config = {
  ...DEFAULT_CONFIG,
  provider: 'openai-compat', endpoint: 'http://a', api_key: 'key-a', model: 'main', context_size: 100_000,
  model_efforts: { B: { small: 'high' } },
  model_connections: {
    primary: 'A',
    others: [
      { name: 'B', provider: 'openai-compat', endpoint: 'http://b', api_key: 'key-b' },
      { name: 'off', provider: 'openai-compat', endpoint: 'http://off', api_key: null, disabled: true },
    ],
    allyFallbacks: [{ connection: 'B', model: 'small' }],
    serviceFallbacks: [],
  },
};

const models: Record<string, object[]> = {
  'http://a': [{ id: 'main' }, { id: 'claude-opus-5-6', context_window: 1_000_000 }, { id: 'toolless', capabilities: [] }],
  'http://b': [{ id: 'small', context_window: 8_000, capabilities: ['tools'] }],
};
const fetchMock = vi.fn(async (url: string) => Response.json({ data: models[url.replace('/v1/models', '')] }));

beforeEach(() => { fetchMock.mockClear(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

it('routes to a model on the primary connection without failover or a larger context', async () => {
  const { config: result, supportsImages } = await resolveDelegateModel(config, { model: 'claude-opus-5-6' });
  expect(result).toMatchObject({ model: 'claude-opus-5-6', endpoint: 'http://a', context_size: 100_000 });
  expect(route(result, 'ally').fallbacks).toEqual([]);
  expect(supportsImages).toBeUndefined();
  expect(config.model).toBe('main');
});

it("uses another connection's credentials, effort, context limit and image support", async () => {
  const { config: result, supportsImages } = await resolveDelegateModel(config, { model: 'small', connection: 'B' });
  expect(result).toMatchObject({ model: 'small', endpoint: 'http://b', api_key: 'key-b', context_size: 8_000 });
  expect(route(result, 'ally').effort).toBe('high');
  expect(supportsImages).toBe(false);
});

it('lists the closest model first when the name is unknown', async () => {
  await expect(resolveDelegateModel(config, { model: 'opus 5.6' }))
    .rejects.toThrow(/Model not found on A: opus 5\.6\. Available models: claude-opus-5-6, .*Other connections: B\./);
});

it.each(['missing', 'off'])('rejects the unusable connection %s before any request', async connection => {
  await expect(resolveDelegateModel(config, { model: 'small', connection }))
    .rejects.toThrow('Available connections: A, B');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects a model without tool support', async () => {
  await expect(resolveDelegateModel(config, { model: 'toolless' })).rejects.toThrow('does not support tools');
});

it('reports a discovery failure, but accepts an exact ID from a server without discovery', async () => {
  fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
  await expect(resolveDelegateModel(config, { model: 'main' })).rejects.toThrow('HTTP 500');
  fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
  expect((await resolveDelegateModel(config, { model: 'custom' })).config.model).toBe('custom');
});

it('stops when the call is cancelled', async () => {
  await expect(resolveDelegateModel(config, { model: 'main' }, AbortSignal.abort())).rejects.toThrow(/abort/i);
});
