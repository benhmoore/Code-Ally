import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listProviderModels, probeModelCapabilities, validateProvider } from '../ProviderAdapter.js';

const sdk = vi.hoisted(() => ({ ctor: vi.fn(), list: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    models = { list: sdk.list };
    constructor(options: unknown) { sdk.ctor(options); }
  },
}));

const level = (supported: boolean) => ({ supported });
const info = (id: string, extra: Record<string, unknown> = {}) => ({
  id, max_input_tokens: 1_000_000, max_tokens: 64_000,
  capabilities: {
    image_input: level(true),
    effort: { supported: true, low: level(true), medium: level(true), high: level(true), xhigh: level(false), max: level(true) },
  },
  ...extra,
});
async function* pages(...items: unknown[]) { for (const item of items) yield item; }

describe('ProviderAdapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  describe('Anthropic discovery', () => {
    beforeEach(() => { sdk.ctor.mockClear(); sdk.list.mockReset(); });

    it('maps Models API facts through the SDK, stripping /v1 from the endpoint', async () => {
      sdk.list.mockReturnValue(pages(
        info('claude-a'),
        info('claude-b', { max_input_tokens: null, max_tokens: null, capabilities: { image_input: level(false), effort: { supported: false } } }),
      ));
      const result = await listProviderModels({ provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1/', api_key: 'k' });
      expect(sdk.ctor).toHaveBeenCalledWith(expect.objectContaining({
        baseURL: 'https://api.anthropic.com', apiKey: 'k', maxRetries: 0,
      }));
      expect(result.models).toEqual([
        { name: 'claude-a', capabilities: { tools: 'supported', images: 'supported' },
          contextWindow: 1_000_000, maxOutputTokens: 64_000, reasoningEfforts: ['low', 'medium', 'high', 'max'] },
        { name: 'claude-b', capabilities: { tools: 'supported', images: 'unsupported' } },
      ]);
    });

    it('leaves the key to the SDK when none is configured and validates the model', async () => {
      sdk.list.mockReturnValue(pages(info('claude-a')));
      const result = await validateProvider({
        provider: 'anthropic', endpoint: 'https://api.anthropic.com', api_key: null, model: 'claude-a',
      });
      expect(sdk.ctor.mock.calls[0]?.[0]).not.toHaveProperty('apiKey');
      expect(result).toMatchObject({ connected: true, modelStatus: 'found' });
      sdk.list.mockReturnValue(pages(info('claude-a')));
      expect(await probeModelCapabilities({ provider: 'anthropic', endpoint: 'https://api.anthropic.com' }, 'claude-a'))
        .toEqual({ tools: 'supported', images: 'supported' });
    });

    it('maps failures to the discovery error contract', async () => {
      sdk.list.mockImplementation(() => { throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 }); });
      const auth = await validateProvider({
        provider: 'anthropic', endpoint: 'https://api.anthropic.com', api_key: 'bad', model: 'm',
      });
      expect(auth).toMatchObject({ connected: false, discoverySupported: true });
      expect(auth.error).toMatch(/API key.*401/);
      sdk.list.mockImplementation(() => { throw Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' }); });
      expect((await listProviderModels({ provider: 'anthropic', endpoint: 'https://api.anthropic.com', api_key: null })).error)
        .toBe('Connection error.');
    });
  });

  it('lists native Ollama models', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      models: [{ name: 'qwen:latest', size: 42, modified_at: 'today' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await listProviderModels({ provider: 'ollama', endpoint: 'http://localhost:11434', api_key: null });
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:11434/api/tags', expect.anything());
    expect(result.models).toEqual([{ name: 'qwen:latest', size: 42, modified: 'today' }]);
  });

  it('lists OpenAI-compatible models with authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'model-a' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await listProviderModels({
      provider: 'openai-compat', endpoint: 'https://models.example/v1', api_key: 'secret',
    });
    expect(fetchMock).toHaveBeenCalledWith('https://models.example/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer secret' }),
    }));
    expect(result.models.map((model) => model.name)).toEqual(['model-a']);
  });

  it('allows manual model configuration when discovery is unsupported', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    const result = await validateProvider({
      provider: 'openai-compat', endpoint: 'https://models.example', api_key: null, model: 'manual-model',
    });
    expect(result).toMatchObject({ connected: true, modelStatus: 'unknown', discoverySupported: false });
  });

  it('reports a missing model when authoritative discovery succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'other' }] }), { status: 200 })));
    const result = await validateProvider({
      provider: 'openai-compat', endpoint: 'https://models.example', api_key: null, model: 'wanted',
    });
    expect(result.modelStatus).toBe('missing');
  });
});
