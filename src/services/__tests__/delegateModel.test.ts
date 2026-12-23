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

it('names only the closest models and their connection when the name is unknown', async () => {
  await expect(resolveDelegateModel(config, { model: 'opus 5.6' }))
    .rejects.toThrow('Model not found on A: opus 5.6. Closest models, with their connection: claude-opus-5-6 (A).');
  await expect(resolveDelegateModel(config, { model: 'smal' })).rejects.toThrow('small (B)');
});

it('finds the only other connection serving the model', async () => {
  const { config: result, connection } = await resolveDelegateModel(config, { model: 'small' });
  expect(connection).toBe('B');
  expect(result).toMatchObject({ endpoint: 'http://b', api_key: 'key-b' });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['http://a/v1/models', 'http://b/v1/models']);
});

it('prefers the primary without contacting other connections', async () => {
  expect((await resolveDelegateModel(config, { model: 'main' })).connection).toBe('A');
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('asks for a connection when several others serve the model', async () => {
  const state = config.model_connections!;
  const several: Config = { ...config, model_connections: { ...state, others: [...state.others, { ...state.others[0]!, name: 'C' }] } };
  await expect(resolveDelegateModel(several, { model: 'small' })).rejects.toThrow('available on B, C. Set connection');
});

it('treats a named connection as binding', async () => {
  await expect(resolveDelegateModel(config, { model: 'small', connection: 'A' }))
    .rejects.toThrow('Model not found on A: small. Closest models, with their connection: small (B).');
  await expect(resolveDelegateModel(config, { model: 'main', connection: 'B' }))
    .rejects.toThrow('main (A)');
});

it('does not reroute a task when the primary is unreachable', async () => {
  fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
  await expect(resolveDelegateModel(config, { model: 'small' }))
    .rejects.toThrow('Could not list models on A: answered with HTTP 500. Closest models, with their connection: small (B).');
});

it('reports connections that could not be checked', async () => {
  fetchMock.mockImplementationOnce(async () => Response.json({ data: models['http://a'] }))
    .mockResolvedValueOnce(new Response('', { status: 503 }));
  await expect(resolveDelegateModel(config, { model: 'small' })).rejects.toThrow('Not checked: B (answered with HTTP 503).');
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
