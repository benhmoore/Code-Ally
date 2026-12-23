import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceRegistry } from '../ServiceRegistry.js';
import { ConfigManager } from '../ConfigManager.js';
import { applyRuntimeConfigUpdates } from '../RuntimeConfigSync.js';
import { choose, saveConnection, setEffort } from '../ModelConnections.js';
import { ModelCommand, parseModelArgs } from '../../agent/commands/ModelCommand.js';
import { CompletionProvider } from '../CompletionProvider.js';
import {
  modelEffort,
  route,
  selection,
  slotEffort,
  validModelEfforts,
  withModelEffort,
  type Connection,
} from '../../config/modelConnections.js';
import { validateConfigValue, DEFAULT_CONFIG } from '../../config/defaults.js';
import { offeredEfforts } from '../../llm/ProviderAdapter.js';
import { createModelClient } from '../../llm/createModelClient.js';
import type { Config } from '../../types/index.js';
import { resultText } from '@agent/commands/__tests__/helpers/resultText.js';

vi.mock('../../config/paths.js', async original => ({
  ...(await original<object>()),
  getBaseConfigFile: () => '/nonexistent/ally-test-config.json',
  ensureDirectories: async () => {},
}));

const small = { connection: 'default', model: 'gpt-oss:20b' };
const large = { connection: 'default', model: 'gpt-oss:120b' };
const b: Connection = { name: 'B', endpoint: 'http://b', api_key: null, provider: 'openai-compat' };
const messages = [{ role: 'user' as const, content: 'hi' }];
const options = () => ({ stream: false, signal: new AbortController().signal });
const sent = (client: unknown) =>
  ((client as any).previewRequest(messages, options()) as { payload: Record<string, any> }).payload.reasoning_effort;

describe('stored efforts and their resolution', () => {
  const base = { reasoning_effort: 'medium' } as Pick<Config, 'reasoning_effort' | 'model_efforts'>;

  it('prefers the remembered effort, treats "default" as unset, and falls back to the global setting', () => {
    const efforts = { default: { a: 'high', b: 'default' } };
    expect(modelEffort({ ...base, model_efforts: efforts }, { connection: 'default', model: 'a' })).toBe('high');
    expect(modelEffort({ ...base, model_efforts: efforts }, { connection: 'default', model: 'b' })).toBeUndefined();
    expect(modelEffort({ ...base, model_efforts: efforts }, { connection: 'default', model: 'c' })).toBe('medium');
    expect(modelEffort({ ...base, model_efforts: efforts }, { connection: 'other', model: 'a' })).toBe('medium');
    expect(modelEffort({ reasoning_effort: undefined }, small)).toBeUndefined();
  });

  it('keeps model IDs with slashes, colons and prototype names unambiguous', () => {
    const id = 'hf.co/org/Model-GGUF:Q4_K_M';
    let efforts = withModelEffort({}, { connection: 'default', model: id }, 'xhigh');
    efforts = withModelEffort({ model_efforts: efforts }, { connection: 'default', model: 'default:x' }, 'low');
    expect(modelEffort({ model_efforts: efforts }, { connection: 'default', model: id })).toBe('xhigh');
    expect(modelEffort({ model_efforts: efforts }, { connection: 'default', model: 'default:x' })).toBe('low');
    const parsed = JSON.parse('{"__proto__":{"toString":"high"}}');
    expect(modelEffort({ reasoning_effort: 'low', model_efforts: parsed }, { connection: 'x', model: 'toString' })).toBe('low');
  });

  it('validates the stored shape through the shared config validator', () => {
    expect(validModelEfforts({ default: { m: 'max', n: 'default' } })).toBe(true);
    expect(validModelEfforts({ default: { m: 'turbo' } })).toBe(false);
    expect(validModelEfforts({ default: 'high' })).toBe(false);
    expect(validModelEfforts([])).toBe(false);
    expect(validateConfigValue('model_efforts', null).valid).toBe(true);
    expect(validateConfigValue('model_efforts', { default: { m: 'xhigh' } }).valid).toBe(true);
    expect(validateConfigValue('model_efforts', { default: { m: 'bad' } }).valid).toBe(false);
    expect(validateConfigValue('reasoning_effort', 'max').valid).toBe(true);
    expect(validateConfigValue('reasoning_effort', 'ultra').valid).toBe(false);
  });

  it('records the effort in a model selection and resolves it for every slot and backup', () => {
    const config = {
      ...DEFAULT_CONFIG,
      model: 'm',
      reasoning_effort: 'low',
      model_connections: { primary: 'default', others: [b], allyFallbacks: [], serviceFallbacks: [] },
    } as Config;
    const patch = selection(config, 'ally', { connection: 'default', model: 'm' }, [{ connection: 'B', model: 'bm' }], 'high');
    expect(patch.model_efforts).toEqual({ default: { m: 'high' } });
    const next = { ...config, ...patch } as Config;
    expect(slotEffort(next, 'ally')).toBe('high');
    expect(slotEffort(next, 'service')).toBe('high');
    expect(route(next, 'ally').effort).toBe('high');
    expect(route(next, 'ally').fallbacks[0]?.reasoningEffort).toBe('low');
    const service = selection(next, 'service', { connection: 'B', model: 'svc' }, [], 'default');
    expect(slotEffort({ ...next, ...service } as Config, 'service')).toBeUndefined();
    expect(selection(config, 'ally', { connection: 'default', model: 'm' }, []).model_efforts).toBeUndefined();
  });
});

describe('live model switching', () => {
  let dir: string;
  let manager: ConfigManager;
  const registry = ServiceRegistry.getInstance();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ally-effort-'));
    manager = new ConfigManager(join(dir, 'config.json'));
    registry.registerInstance('config_manager', manager);
    await manager.setValues({
      provider: 'openai-compat',
      endpoint: 'http://a',
      model: small.model,
      reasoning_effort: 'low',
    });
    await saveConnection(registry, undefined, b);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: [{ id: small.model }, { id: large.model }].map(m => ({ ...m, capabilities: ['tools'] })) }))
    );
  });
  afterEach(async () => {
    await registry.shutdown();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function clients() {
    const main = await createModelClient({ config: manager.getConfig() });
    const service = await createModelClient({ config: manager.getConfig(), slot: 'service' });
    registry.registerInstance('model_client', main);
    registry.registerInstance('service_model_client', service);
    return { main, service };
  }

  it('builds clients with the remembered effort and restores it when switching back', async () => {
    const { main, service } = await clients();
    expect(sent(main)).toBe('low');
    await choose(registry, 'ally', small, [], 'high');
    expect(sent(main)).toBe('high');
    // Background follows the primary model while no service model is set.
    expect(sent(service)).toBe('high');
    await choose(registry, 'ally', large, [], 'max');
    expect(sent(main)).toBe('high'); // max is clamped by this transport
    expect(manager.getConfig().model_efforts).toEqual({ default: { [small.model]: 'high', [large.model]: 'max' } });
    await choose(registry, 'ally', large, [], 'default');
    expect(sent(main)).toBeUndefined();
    await choose(registry, 'ally', small);
    expect(sent(main)).toBe('high');
    const fresh = await createModelClient({ config: manager.getConfig() });
    expect(sent(fresh)).toBe('high');
  });

  it('applies the global setting only to models without a remembered effort', async () => {
    const { main } = await clients();
    await choose(registry, 'ally', small, [], 'medium');
    await manager.setValue('reasoning_effort', 'high');
    applyRuntimeConfigUpdates(registry, { reasoning_effort: 'high' });
    expect(sent(main)).toBe('medium');
    await choose(registry, 'ally', large);
    expect(sent(main)).toBe('high');
    await manager.setValue('reasoning_effort', 'xhigh');
    applyRuntimeConfigUpdates(registry, { reasoning_effort: 'xhigh' });
    expect(sent(main)).toBe('high'); // clamped from xhigh
  });

  it('resolves background and vision slots from their own model', async () => {
    const { main, service } = await clients();
    await choose(registry, 'service', large, [], 'medium');
    expect(sent(service)).toBe('medium');
    expect(sent(main)).toBe('low');
    await choose(registry, 'vision', { connection: 'B', model: 'gpt-oss:vision' }, [], 'high');
    expect(manager.getConfig().model_efforts?.B).toEqual({ 'gpt-oss:vision': 'high' });
  });

  it('changes only the current model effort with setEffort and reapplies it live', async () => {
    const { main } = await clients();
    expect(await setEffort(registry, 'ally', 'medium')).toContain('Reasoning effort · medium');
    expect(sent(main)).toBe('medium');
    expect(manager.getConfig().model).toBe(small.model);
    await setEffort(registry, 'ally', 'default');
    expect(sent(main)).toBeUndefined();
  });

  it('gives each backup its own remembered effort, clamped by its transport', async () => {
    await manager.setValues({
      model_efforts: { default: { [small.model]: 'low' }, B: { [large.model]: 'max' } },
    });
    await choose(registry, 'ally', small, [{ connection: 'B', model: large.model }]);
    const client = await createModelClient({ config: manager.getConfig() });
    const bodies: [string, unknown][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        bodies.push([url, JSON.parse(String(init.body)).reasoning_effort]);
        if (url.startsWith('http://a')) return new Response('busy', { status: 503 });
        return Response.json({ choices: [{ message: { content: 'done' } }] });
      })
    );
    expect((await client.send([], { signal: new AbortController().signal, retryPolicy: 'foreground' })).content).toBe('done');
    expect(bodies[0]).toEqual(['http://a/v1/chat/completions', 'low']);
    expect(bodies.at(-1)).toEqual(['http://b/v1/chat/completions', 'high']);
    await client.close?.();
  });

  it('moves remembered efforts with a renamed connection and drops them when it is removed or repointed', async () => {
    await manager.setValues({ model_efforts: { B: { m: 'high' }, default: { n: 'low' } } });
    await saveConnection(registry, 'B', { ...b, name: 'B2' });
    expect(manager.getConfig().model_efforts).toEqual({ default: { n: 'low' }, B2: { m: 'high' } });
    await saveConnection(registry, 'B2', { ...b, name: 'B2', endpoint: 'http://elsewhere' });
    expect(manager.getConfig().model_efforts).toEqual({ default: { n: 'low' } });
    await saveConnection(registry, undefined, b);
    await manager.setValues({ model_efforts: { B: { m: 'high' } } });
    await saveConnection(registry, 'B');
    expect(manager.getConfig().model_efforts).toEqual({});
  });

  describe('/model effort commands', () => {
    const run = (...args: string[]) => new ModelCommand().execute(args, [], registry);

    it('sets an effort with a model and connection and validates it against the offered levels', async () => {
      const bad = await run(large.model, '--connection', 'default', '--effort', 'max');
      expect(resultText(bad)).toMatch(/offers low, medium, high/);
      expect(manager.getConfig().model).toBe(small.model);
      expect(resultText(await run(large.model, '--connection', 'default', '--effort', 'turbo'))).toMatch(/Unknown reasoning effort/);
      const ok = await run(large.model, '--effort', 'high', '--connection', 'default');
      expect(resultText(ok)).toContain('effort high');
      expect(manager.getConfig().model).toBe(large.model);
      expect(modelEffort(manager.getConfig(), large)).toBe('high');
    });

    it('works without --connection on a configuration with a single endpoint', async () => {
      await manager.setValues({ model_connections: null });
      const ok = await run(large.model, '--effort', 'medium');
      expect(resultText(ok)).toContain('effort medium');
      expect(modelEffort(manager.getConfig(), large)).toBe('medium');
    });

    it('changes only the current model with /model effort and clears with default', async () => {
      expect(resultText(await run('effort', 'high'))).toContain('Reasoning effort · high');
      expect(modelEffort(manager.getConfig(), small)).toBe('high');
      expect(resultText(await run('effort', 'xhigh'))).toMatch(/offers low, medium, high/);
      expect(resultText(await run('effort', 'default'))).toContain('Model default');
      expect(modelEffort(manager.getConfig(), small)).toBeUndefined();
      expect(resultText(await run('effort'))).toMatch(/Offered: default, low, medium, high/);
      expect(resultText(await run('--effort', 'low'))).toContain('low');
      expect(modelEffort(manager.getConfig(), small)).toBe('low');
    });

    it('completes effort levels', async () => {
      const completion = new CompletionProvider(manager);
      const values = (input: string) => completion.getCompletions(input, input.length).then(list => list.map(c => c.value));
      expect(await values('/model effort ')).toEqual(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(await values('/model foo --effort x')).toEqual(['xhigh']);
    });
  });
});

describe('parseModelArgs', () => {
  it('extracts flags anywhere and the role and model name', () => {
    expect(parseModelArgs(['service', 'a', 'b', '--effort', 'High', '--connection', 'X'])).toEqual({
      role: 'service', model: 'a b', connection: 'X', effort: 'high', effortOnly: false,
    });
    expect(parseModelArgs(['--connection', 'X', 'm'])).toMatchObject({ role: 'ally', model: 'm', connection: 'X' });
  });

  it('recognizes the effort subcommand, optionally with a role', () => {
    expect(parseModelArgs(['effort', 'max'])).toMatchObject({ effortOnly: true, effort: 'max', model: '' });
    expect(parseModelArgs(['vision', 'effort', 'default'])).toMatchObject({ role: 'vision', effortOnly: true, effort: 'default' });
    expect(parseModelArgs(['effort']).effortOnly).toBe(true);
    expect(parseModelArgs(['effort']).effort).toBeUndefined();
  });

  it('rejects missing flag values and unknown levels', () => {
    expect(parseModelArgs(['m', '--effort']).error).toMatch(/Usage/);
    expect(parseModelArgs(['m', '--effort', '--connection', 'x']).error).toMatch(/Usage/);
    expect(parseModelArgs(['m', '--effort', 'huge']).error).toMatch(/Unknown reasoning effort/);
    expect(parseModelArgs(['effort', 'huge']).error).toMatch(/Unknown reasoning effort/);
  });
});

describe('offeredEfforts', () => {
  afterEach(() => vi.unstubAllGlobals());
  const ollama = { provider: 'ollama' as const, endpoint: 'http://o' };

  it('prefers discovered levels', async () => {
    expect(await offeredEfforts(ollama, 'anything', { reasoningEfforts: ['low', 'max'] })).toEqual(['low', 'max']);
  });

  it('offers Ollama levels only for graded-thinking models that report the thinking capability', async () => {
    const show = vi.fn(async () => Response.json({ capabilities: ['completion', 'thinking'] }));
    vi.stubGlobal('fetch', show);
    expect(await offeredEfforts(ollama, 'qwen4:35b')).toEqual(['low', 'medium', 'high']);
    expect(await offeredEfforts(ollama, 'llama3.2')).toEqual([]);
    expect(await offeredEfforts(ollama, 'deepseek-r1:32b')).toEqual([]); // on/off only
    expect(show).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ capabilities: ['completion'] })));
    expect(await offeredEfforts(ollama, 'qwen4:35b')).toEqual([]);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await offeredEfforts(ollama, 'gpt-oss:20b')).toEqual(['low', 'medium', 'high']);
  });

  it('uses provider defaults for the other protocols', async () => {
    expect(await offeredEfforts({ provider: 'openai-compat', endpoint: 'http://x' }, 'any')).toEqual(['low', 'medium', 'high']);
    expect(await offeredEfforts({ provider: 'openai-responses' as const, endpoint: 'https://api.openai.com' }, 'gpt-5.4')).toEqual(['low', 'medium', 'high']);
    expect(await offeredEfforts({ provider: 'openai-responses' as const, endpoint: 'https://api.openai.com' }, 'gpt-4o')).toEqual([]);
  });
});
