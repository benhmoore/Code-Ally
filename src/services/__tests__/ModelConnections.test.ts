import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceRegistry } from '../ServiceRegistry.js';
import { ConfigManager } from '../ConfigManager.js';
import { CompletionProvider } from '../CompletionProvider.js';
import { choose, saveConnection } from '../ModelConnections.js';
import { discover, groupModels } from '../modelCatalog.js';
import { commandSession } from '../../agent/commands/__tests__/helpers/commandSession.js';
import { providerPinsConversation } from '../../config/providers.js';
import { connections, selection, route, type Connection } from '../../config/modelConnections.js';
import { createModelClient } from '../../llm/createModelClient.js';
import { ActivityStream } from '../ActivityStream.js';
import { resultText } from '@agent/commands/__tests__/helpers/resultText.js';

vi.mock('../../config/paths.js', async original => ({
  ...(await original<object>()),
  getBaseConfigFile: () => '/nonexistent/ally-test-config.json',
  ensureDirectories: async () => {},
}));

let dir: string;
let manager: ConfigManager;
const registry = ServiceRegistry.getInstance();
const b: Connection = { name: 'B', endpoint: 'http://b', api_key: 'secret-B', provider: 'openai-compat' };
const c: Connection = { ...b, name: 'C', endpoint: 'http://c', api_key: null };
const target = { connection: 'default', model: 'shared' };
const backup = { connection: 'B', model: 'alias' };
const request = () => ({ signal: new AbortController().signal });
const success = () => Response.json({ choices: [{ message: { content: 'done' } }] });
const list = (url: string) =>
  Response.json({
    data: (url.startsWith('http://b') ? ['alias', 'shared'] : ['shared']).map(id => ({ id, capabilities: ['tools'] })),
  });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-route-'));
  manager = new ConfigManager(join(dir, 'config.json'));
  registry.registerInstance('config_manager', manager);
  await manager.setValues({ provider: 'openai-compat', endpoint: 'http://a', api_key: 'secret-A', model: 'shared' });
  await saveConnection(registry, undefined, b);
  vi.stubGlobal('fetch', vi.fn(list));
});
afterEach(async () => {
  await registry.shutdown();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it('imports the flat connection, encrypts both credentials and restores independent slots', async () => {
  const events = new ActivityStream();
  const emit = vi.spyOn(events, 'emit');
  registry.registerInstance('activity_stream', events);
  const main = await createModelClient({ config: manager.getConfig() });
  const service = await createModelClient({ config: manager.getConfig(), slot: 'service' });
  registry.registerInstance('model_client', main);
  registry.registerInstance('service_model_client', service);
  await choose(registry, 'service', target);
  await choose(registry, 'ally', backup);
  expect(main.endpoint).toBe('http://b');
  expect(main.modelName).toBe('alias');
  expect(service.endpoint).toBe('http://a');
  expect(service.modelName).toBe('shared');
  const file = join(dir, 'config.json');
  for (const text of [await readFile(file, 'utf8'), manager.exportConfig(), JSON.stringify(emit.mock.calls)])
    expect(text).not.toMatch(/secret-[AB]/);
  const reloaded = new ConfigManager(file);
  await reloaded.initialize();
  expect(route(reloaded.getConfig(), 'service').preferred.api_key).toBe('secret-A');
  expect(route(reloaded.getConfig(), 'ally').preferred.api_key).toBe('secret-B');
  await expect(saveConnection(registry, 'default')).rejects.toThrow(/runs the (background|vision|primary) model/);
  await expect(saveConnection(registry, 'B')).rejects.toThrow(/runs the (background|vision|primary) model/);
});

it('combines live catalogs and resolves unique names, requiring disambiguation for duplicates', async () => {
  const { run } = commandSession({}, {}, registry);
  expect(groupModels(await discover(manager.getConfig()))).toEqual([
    ['alias', ['B']],
    ['shared', ['default', 'B']],
  ]);
  const completion = new CompletionProvider(registry);
  expect((await completion.getCompletions('/model al', 9)).map(c => c.value)).toContain('alias');
  expect(resultText(await run('/model shared'))).toContain('--connection');
  await run('/model alias');
  expect(manager.getConfig().endpoint).toBe(b.endpoint);
  await run('/model background shared --connection default');
  expect(route(manager.getConfig(), 'service').preferred.endpoint).toBe('http://a');
});

it('isolates discovery failures and never contacts disabled connections', async () => {
  await saveConnection(registry, undefined, { ...c, disabled: true });
  const fetch = vi.fn(async (url: string) =>
    url.startsWith('http://b') ? list(url) : Promise.reject(new Error('offline'))
  );
  vi.stubGlobal('fetch', fetch);
  const reports = await discover(manager.getConfig());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(reports[0]?.error).toBe('offline');
  expect(groupModels(reports)).toContainEqual(['alias', ['B']]);
});

it('preserves ordered aliases, backing off failed hosts and recovering in preference order', async () => {
  await saveConnection(registry, undefined, c);
  await choose(registry, 'ally', target, [backup, { connection: 'C', model: 'last' }]);
  const client = await createModelClient({ config: manager.getConfig() });
  const seen: unknown[] = [];
  let recovered = false;
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      seen.push([url, new Headers(init.headers).get('Authorization'), JSON.parse(String(init.body)).model]);
      if (recovered || url.startsWith('http://c')) return success();
      if (url.startsWith('http://a')) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return new Response('busy', { status: 503 });
    })
  );
  expect((await client.send([], { ...request(), retryPolicy: 'foreground' })).content).toBe('done');
  expect(seen).toEqual([
    ['http://a/v1/chat/completions', 'Bearer secret-A', 'shared'],
    ['http://b/v1/chat/completions', 'Bearer secret-B', 'alias'],
    ['http://c/v1/chat/completions', null, 'last'],
  ]);
  recovered = true;
  await client.send([], request());
  expect(seen.at(-1)).toEqual(seen[2]);
  vi.mocked(Date.now).mockReturnValue(now + 31000);
  await client.send([], request());
  expect(seen.at(-1)).toEqual(seen[0]);
  await client.close?.();
});

it('does not redirect authentication errors, cancellations or native replay', async () => {
  await choose(registry, 'ally', target, [backup]);
  const client = await createModelClient({ config: manager.getConfig() });
  const fetch = vi.fn(async () => new Response('unauthorized', { status: 401 }));
  vi.stubGlobal('fetch', fetch);
  expect((await client.send([], request())).error).toBe(true);
  expect((await client.send([], { signal: AbortSignal.abort() })).interrupted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(() => selection(manager.getConfig(), 'ally', target, [target])).toThrow(/once/);
  expect(() => selection({ ...manager.getConfig(), provider: 'openai-responses' }, 'ally', target, [backup])).toThrow(
    /pinned/
  );
  await client.close?.();
});

it('rejects fallbacks involving any conversation-pinning provider', () => {
  const config = manager.getConfig();
  const anthropic: Connection = { name: 'A2', endpoint: 'https://api.anthropic.com', api_key: null, provider: 'anthropic' };
  const withAnthropic = { ...config, model_connections: { ...config.model_connections, others: [b, anthropic] } } as typeof config;
  expect(() => selection(withAnthropic, 'ally', { connection: 'A2', model: 'm' }, [backup])).toThrow(
    /Anthropic and OpenAI Responses conversations must stay pinned/
  );
  expect(() => selection(withAnthropic, 'ally', target, [{ connection: 'A2', model: 'm' }])).toThrow(/pinned/);
  expect(providerPinsConversation('anthropic')).toBe(true);
  expect(providerPinsConversation('openai-responses')).toBe(true);
  expect(providerPinsConversation('openai-compat')).toBe(false);
  expect(providerPinsConversation('ollama')).toBe(false);
  expect(providerPinsConversation(undefined)).toBe(false);
});

it('does not fail over after streamed content', async () => {
  await choose(registry, 'ally', target, [backup]);
  const client = await createModelClient({ config: manager.getConfig() });
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
          },
          pull(controller) {
            controller.error(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
          },
        })
      )
  );
  vi.stubGlobal('fetch', fetch);
  const response = await client.send([], { ...request(), stream: true, activityStream: new ActivityStream() });
  expect(response.content).toContain('partial');
  expect(fetch).toHaveBeenCalledTimes(1);
  await client.close?.();
});

it('revokes backups on destination changes and blocks credential reuse', async () => {
  await choose(registry, 'ally', target, [backup]);
  await saveConnection(registry, 'B', { ...b, name: 'renamed' });
  expect(route(manager.getConfig(), 'ally').fallbacks[0]?.name).toBe('renamed');
  await saveConnection(registry, 'renamed', { ...c, name: 'renamed' });
  expect(route(manager.getConfig(), 'ally').fallbacks).toEqual([]);
  await manager.setValue('endpoint', 'http://elsewhere');
  expect(manager.getConfig().api_key).toBeNull();
  await saveConnection(registry, 'renamed');
  expect(connections(manager.getConfig())).toHaveLength(1);
});

it('guards endpoint-only switches before probing or saving', async () => {
  registry.registerInstance('agent', {
    getModelIdentityChangeBlock: (next: any) => (next.endpoint === b.endpoint ? 'busy' : null),
  } as any);
  await expect(choose(registry, 'ally', { connection: 'B', model: 'shared' })).rejects.toThrow('busy');
  expect(fetch).not.toHaveBeenCalled();
  expect(manager.getConfig().endpoint).toBe('http://a');
});

it('rejects known tool-less backups for coding, while permitting them for background work', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.startsWith(b.endpoint) ? Response.json({ data: [{ id: 'alias', capabilities: [] }] }) : list(url)
    )
  );
  await expect(choose(registry, 'ally', target, [backup])).rejects.toThrow(/does not support tools/);
  expect(route(manager.getConfig(), 'ally').fallbacks).toHaveLength(0);
  await choose(registry, 'service', target, [backup]);
  expect(route(manager.getConfig(), 'service').fallbacks[0]?.model).toBe('alias');
});

it('keeps live requests on their original route during a configuration change', async () => {
  await choose(registry, 'ally', target, [backup]);
  const client = await createModelClient({ config: manager.getConfig() });
  registry.registerInstance('model_client', client);
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => {
    release = resolve;
  });
  const requests = vi.fn(async (url: string) => (url.endsWith('/models') ? list(url) : success()));
  requests.mockImplementationOnce(() => pending);
  vi.stubGlobal('fetch', requests);
  const first = client.send([], request());
  await choose(registry, 'ally', target);
  release(new Response('busy', { status: 503 }));
  expect((await first).content).toBe('done');
  expect(requests.mock.calls.at(-1)?.[0]).toBe('http://b/v1/chat/completions');
  await client.send([], request());
  expect(requests.mock.calls.at(-1)?.[0]).toBe('http://a/v1/chat/completions');
});

it('pins vision independently and protects its destination across edits and restarts', async () => {
  const { run, confirm } = commandSession({}, {}, registry);
  // It is asked about, because no connection lists it.
  await confirm('/model vision observer --connection B');
  expect(manager.getConfig().model_connections?.vision).toEqual({connection:'B',model:'observer'});
  expect(manager.getConfig().model).toBe('shared');
  await expect(saveConnection(registry,'B',{ ...b, endpoint:'http://other' })).rejects.toThrow(/vision/);
  await expect(saveConnection(registry,'B')).rejects.toThrow(/runs the (background|vision|primary) model/);
  await saveConnection(registry,'B',{...b,name:'studio'});
  const reloaded = new ConfigManager(join(dir, 'config.json'));
  await reloaded.initialize();
  expect(reloaded.getConfig().model_connections?.vision?.connection).toBe('studio');
  await run('/model vision --reset');
  expect(manager.getConfig().model_connections?.vision).toBeUndefined();
  await saveConnection(registry,'studio');
});
