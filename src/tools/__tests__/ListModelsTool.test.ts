import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import type { Config } from '../../types/index.js';
import { ListModelsTool } from '../ListModelsTool.js';

const config: Config = {
  ...DEFAULT_CONFIG,
  provider: 'openai-compat', endpoint: 'http://a', api_key: 'secret-a', model: 'main',
  model_connections: {
    primary: 'A',
    others: [
      { name: 'ollama', provider: 'ollama', endpoint: 'http://local', api_key: null },
      { name: 'down', provider: 'openai-compat', endpoint: 'http://down', api_key: 'secret-down' },
      { name: 'off', provider: 'openai-compat', endpoint: 'http://off', api_key: null, disabled: true },
    ],
    allyFallbacks: [],
    serviceFallbacks: [],
  },
};

let primary: object[];
const run = (args: object = {}) => new ListModelsTool(new ActivityStream()).execute(args, 'call');
const names = (result: any) => result.models.map((entry: any) => entry.model);

beforeEach(() => {
  primary = [{ id: 'main' }, { id: 'qwen3:14b' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('http://a/')) return Response.json({ data: primary });
    if (url.startsWith('http://local/')) return Response.json({ models: [
      { name: 'qwen4:35b-a3b-nvfp4', capabilities: ['tools', 'vision'] }, { name: 'embed', capabilities: [] },
    ] });
    return new Response('', { status: 503 });
  }));
  ServiceRegistry.getInstance().registerInstance('config_manager', { getConfig: () => config } as any);
});
afterEach(() => vi.unstubAllGlobals());

it('answers a loose name with the exact ID and connection', async () => {
  const result = await run({ query: 'qwen4' });
  expect(result).toMatchObject({
    success: true, models: [{ model: 'qwen4:35b-a3b-nvfp4', connection: 'ollama', images: true }],
  });
  expect(names(await run({ query: 'Qwen 4' }))).toEqual(['qwen4:35b-a3b-nvfp4']);
  expect(result.display_content).toBe('qwen4:35b-a3b-nvfp4 · ollama');
  const nothing = await run({ query: 'llama' });
  expect(names(nothing)).toEqual([]);
  expect(nothing.display_content).toBe('No matching models');
});

it('lists every enabled connection, keeps failures visible and hides secrets', async () => {
  const result = await run();
  expect(names(result)).toEqual(['main', 'qwen3:14b', 'qwen4:35b-a3b-nvfp4', 'embed']);
  expect(result.models).toContainEqual({ model: 'embed', connection: 'ollama', can_delegate: false });
  expect(result.connections).toEqual([
    { name: 'A', provider: 'openai-compat', primary: true, model_count: 2 },
    { name: 'ollama', provider: 'ollama', model_count: 2 },
    { name: 'down', provider: 'openai-compat', error: 'answered with HTTP 503' },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/secret|http:\/\//);
});

it('bounds a long list and says how many were omitted', async () => {
  primary = Array.from({ length: 500 }, (_, index) => ({ id: `vendor/model-${index}` }));
  const result = await run({ query: 'vendor' });
  expect(result.models.length).toBeGreaterThan(0);
  expect(result.models.length + result.omitted).toBe(500);
});
