import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIResponsesClient } from '../OpenAIResponsesClient.js';
import { validateProvider } from '../ProviderAdapter.js';

const config = {
  provider: 'openai-responses' as const, endpoint: 'https://api.openai.com/v1/', api_key: null, model: 'gpt-6.3-astra',
};
const http = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv('OPENAI_API_KEY', 'environment-key');
  vi.stubGlobal('fetch', http.mockReset());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenAI Responses authentication', () => {
  it.each([null, 'saved-key'])('uses the same credential for discovery and generation with api_key=%s', async api_key => {
    http.mockResolvedValueOnce(Response.json({ data: [{ id: config.model }] }))
      .mockResolvedValueOnce(Response.json({
        object: 'response', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello' }] }],
      }));
    expect(await validateProvider({ ...config, api_key })).toMatchObject({ connected: true, modelStatus: 'found' });
    const client = new OpenAIResponsesClient({
      endpoint: config.endpoint, modelName: config.model, apiKey: api_key ?? undefined,
      contextSize: 32768, maxTokens: 4096, reasoningEffort: 'low', temperature: 0.2,
    });
    const reply = await client.send([{ role: 'user', content: 'Hi' }], {
      stream: false, signal: new AbortController().signal,
    });
    expect(reply.content).toBe('Hello');
    expect(http.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.openai.com/v1/models', 'https://api.openai.com/v1/responses',
    ]);
    for (const [, init] of http.mock.calls)
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${api_key ?? 'environment-key'}`);
    const body = JSON.parse(String(http.mock.calls[1]![1]?.body));
    expect(body).toMatchObject({ store: false, reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'] });
    expect(body).not.toHaveProperty('temperature');
  });

  it.each(['http', 'stream', 'failed'])('stops at a spending limit reported by %s', async mode => {
    const error = {
      code: 'api_key_spend_limit_exceeded', type: 'insufficient_quota',
      message: 'Your API key has reached its configured spend limit. See https://example.org/key_private',
    };
    http.mockResolvedValueOnce(mode === 'http' ? Response.json({ error }, { status: 429 })
      : mode === 'stream' ? new Response(`event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }) : Response.json({ object: 'response', status: 'failed', error, output: [] }));
    const client = new OpenAIResponsesClient({
      endpoint: config.endpoint, modelName: config.model, contextSize: 32768, maxTokens: 4096,
    });
    await expect(client.send([{ role: 'user', content: 'Hi' }], {
      stream: mode === 'stream', signal: new AbortController().signal,
    })).rejects.toMatchObject({ name: 'ModelRequestError', message: expect.stringMatching(/^This API key reached its spending limit.*connections\.$/) });
    expect(http).toHaveBeenCalledOnce();
  });

  it('explains missing and rejected credentials without echoing secrets', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    expect((await validateProvider(config)).error).toContain('OPENAI_API_KEY');
    expect(http).not.toHaveBeenCalled();
    http.mockResolvedValueOnce(Response.json({ error: { message: 'invalid saved-key' } }, { status: 401 }));
    const result = await validateProvider({ ...config, api_key: 'saved-key' });
    expect(result.error).toMatch(/401.*OPENAI_API_KEY/);
    expect(result.error).not.toContain('saved-key');
  });

  it('keeps the environment credential off custom endpoints and compatible chat servers', async () => {
    http.mockImplementation(async () => Response.json({ data: [] }));
    const endpoint = 'https://api.openai.com.example.org';
    await validateProvider({ ...config, endpoint });
    await validateProvider({ ...config, provider: 'openai-compat' });
    for (const [, init] of http.mock.calls) expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });
});
