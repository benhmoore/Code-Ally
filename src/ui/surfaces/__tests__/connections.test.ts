import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { route } from '@config/modelConnections.js';
import { ConfigManager } from '@services/ConfigManager.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { addConnectionPage, connectionsPage, modelPage } from '../connections.js';

let dir: string, manager: ConfigManager;
const registry = ServiceRegistry.getInstance();
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-connections-'));
  manager = new ConfigManager(join(dir, 'config.json'));
  registry.registerInstance('config_manager', manager);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await registry.shutdown();
  await rm(dir, { recursive: true, force: true });
});
const answer = (respond: (url: string) => unknown) =>
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => Response.json(respond(String(url)))));

const two = {
  primary: 'local',
  others: [{ name: 'second', endpoint: 'https://second.test', provider: 'openai-compat' as const, api_key: null }],
  allyFallbacks: [], serviceFallbacks: [],
};

it('adds an endpoint with a hidden key, then uses one of its models in the background', async () => {
  answer(url => url.includes('localhost') ? { models: [] } : { data: [{ id: 'remote-model' }] });
  const at = walk(connectionsPage({ registry }), addConnectionPage({ registry }));
  await at.choose('openai-compat');
  expect(await at.page()).toMatchObject({ kind: 'form', fields: [{ id: 'name' }, { id: 'endpoint' }, { id: 'key', secret: true }] });
  await at.type('not a name');
  expect((await at.draft())?.fields.name?.error).toContain('Use a new name');
  await at.type('remote');
  await at.type('https://user:secret@remote.test');
  expect((await at.draft())?.fields.endpoint?.error).toBeDefined();
  await at.type('https://remote.test');
  await at.type('hidden-key');
  expect(await at.title()).toBe('Model connections');
  expect(JSON.stringify([await at.page(), at.notices])).not.toContain('hidden-key');
  await vi.waitFor(async () => expect((await at.row('connection:remote')).meta).toContain('1 model'));
  await at.choose('connection:remote', 'service', 'model:remote-model', 'remote');
  expect(await at.title()).toBe('Reasoning effort');
  await at.choose((await at.ids())[0]!);
  const chosen = route(manager.getConfig(), 'service');
  expect(chosen.model).toBe('remote-model');
  expect(chosen.preferred.api_key).toBe('hidden-key');
  expect(manager.getConfig().endpoint).toContain('localhost');
});

it('asks once before it adds an endpoint that does not answer', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  const at = walk(addConnectionPage({ registry }));
  await at.choose('ollama');
  await at.type('spare');
  await at.type('http://spare.test:1');
  await at.type('');
  expect(await at.page()).toMatchObject({ title: 'Add "spare" anyway?', text: expect.stringContaining('http://spare.test:1') });
  await at.choose('cancel');
  expect((await at.draft())?.fields.endpoint?.text).toBe('http://spare.test:1');
  expect(manager.getConfig().model_connections?.others ?? []).toHaveLength(0);
  await at.type('');
  await at.choose('confirm');
  expect(manager.getConfig().model_connections?.others).toMatchObject([{ name: 'spare', endpoint: 'http://spare.test:1' }]);
});

describe('changing a connection', () => {
  const other = () => manager.getConfig().model_connections!.others[0]!;
  const open = async (api_key: string | null = null) => {
    answer(() => ({ data: [] }));
    await manager.setValues({ model_connections: { ...two, others: [{ ...two.others[0]!, api_key }] } });
    const at = walk(connectionsPage({ registry }));
    await at.choose('connection:second');
    return at;
  };

  it('changes one part, leaves the others, and stays with the connection', async () => {
    const at = await open('kept-key');
    await at.choose('name');
    expect(await at.page()).toMatchObject({ kind: 'form', fields: [{ initial: 'second' }] });
    await at.type('renamed');
    expect(await at.title()).toBe('renamed');
    expect(other()).toEqual({ ...two.others[0], name: 'renamed', api_key: 'kept-key' });
  });

  it('says that a key is deleted before the address it was for changes', async () => {
    const at = await open('kept-key');
    await at.choose('endpoint');
    await at.type('https://elsewhere.test');
    expect(await at.page()).toMatchObject({ text: expect.stringContaining('API key is deleted') });
    expect(other().endpoint).toBe('https://second.test');
    await at.choose('confirm');
    expect(other()).toMatchObject({ endpoint: 'https://elsewhere.test', api_key: null });
    expect(await at.title()).toBe('second');
  });

  it('says why a connection in use can be neither removed nor disabled', async () => {
    const at = await open();
    expect((await at.row('remove')).unavailable).toBeUndefined();
    await manager.setValues({ model_connections: { ...two, vision: { connection: 'second', model: 'eyes' } } });
    const seeing = walk(connectionsPage({ registry }));
    await seeing.choose('connection:second');
    for (const id of ['remove', 'toggle', 'endpoint', 'provider']) expect((await seeing.row(id)).unavailable, id).toBe('runs the vision model');
    const primary = walk(connectionsPage({ registry }));
    await primary.choose('connection:local');
    for (const id of ['remove', 'toggle']) expect((await primary.row(id)).unavailable, id).toBe('runs the primary model');
    expect((await primary.row('endpoint')).unavailable).toBeUndefined();
  });

  it('never shows a key, and deletes it only when it is asked to', async () => {
    const at = await open('kept-key');
    expect(JSON.stringify(await at.page())).not.toContain('kept-key');
    await at.choose('key');
    expect(JSON.stringify(await at.page())).not.toContain('kept-key');
    await at.type('new-key');
    expect(other().api_key).toBe('new-key');
    await at.choose('forget', 'cancel');
    expect(other().api_key).toBe('new-key');
    await at.choose('forget', 'confirm');
    expect(other().api_key).toBeNull();
  });

  it('marks the provider in use', async () => {
    const at = await open();
    await at.choose('provider');
    expect((await at.rows()).filter(row => row.current).map(row => row.id)).toEqual(['openai-compat']);
  });
});

it('saves a list of backups only when it is asked to', async () => {
  answer(() => ({ data: [{ id: 'shared', capabilities: ['tools'] }] }));
  await manager.setValues({
    provider: 'openai-compat', model: 'shared',
    model_connections: two,
  });
  const at = walk(modelPage({ registry }, 'ally'));
  await vi.waitFor(async () => expect((await at.row('model:shared')).meta).toBe('on local'));
  await at.choose('model:shared', 'backups:local');
  expect(await at.page()).toMatchObject({ text: 'A backup receives this conversation and its tool results.' });
  await at.choose('add:second', 'model:shared');
  expect(await at.row('backup:second')).toMatchObject({ label: '1. second', meta: 'shared' });
  expect(route(manager.getConfig(), 'ally').fallbacks).toHaveLength(0);
  await at.choose('save');
  await at.choose((await at.ids())[0]!);
  expect(route(manager.getConfig(), 'ally').fallbacks[0]?.name).toBe('second');
  expect(at.notices).toHaveLength(1);
});

it('does not ask where to run a model that has one place to run and cannot have backups', async () => {
  answer(url => url.includes('second.test')
    ? { data: [{ id: 'pinned-model' }] }
    : { models: [{ name: 'local-model', capabilities: ['tools'] }] });
  await manager.setValues({ model_connections: { ...two, others: [{ ...two.others[0]!, provider: 'openai-responses', api_key: 'test-key' }] } });
  const at = walk(modelPage({ registry }, 'ally'));
  await vi.waitFor(async () => expect(await at.ids()).toEqual(expect.arrayContaining(['model:pinned-model', 'model:local-model'])));
  expect((await at.row('model:pinned-model')).open).toBeUndefined();
  expect((await at.row('model:local-model')).open).toBeDefined();
  await at.choose('model:pinned-model');
  expect(route(manager.getConfig(), 'ally')).toMatchObject({ model: 'pinned-model', preferred: { name: 'second' } });
  expect(at.close).toHaveBeenCalledOnce();
});

it('says where images go before it uses a vision model, and can go back to the primary one', async () => {
  answer(() => ({ models: [{ name: 'text-only', capabilities: ['tools'] }, { name: 'observer', capabilities: ['vision'] }] }));
  const at = walk(modelPage({ registry }, 'vision'));
  await vi.waitFor(async () => expect(await at.ids()).toContain('model:observer'));
  expect(await at.ids()).not.toContain('model:text-only');
  await at.choose('model:observer');
  expect(await at.page()).toMatchObject({ text: expect.stringContaining('2,000 characters') });
  const [first] = await at.rows();
  expect(first!.detail).toBe(manager.getConfig().endpoint);
  await at.choose(first!.id);
  expect(manager.getConfig().model_connections?.vision?.model).toBe('observer');
  expect(at.close).toHaveBeenCalledOnce();
  await walk(modelPage({ registry }, 'vision')).choose('native');
  expect(manager.getConfig().model_connections?.vision).toBeUndefined();
});

describe('reasoning effort', () => {
  it('starts with the default of the model and marks the level in use', async () => {
    answer(() => ({ data: [{ id: 'thinker' }, { id: 'plain', capabilities: ['tools'] }] }));
    await manager.setValues({
      provider: 'openai-compat', model: 'thinker', reasoning_effort: 'medium', model_efforts: { default: { thinker: 'high' } },
    });
    const at = walk(modelPage({ registry }, 'ally'));
    await vi.waitFor(async () => expect((await at.row('effort')).meta).toBe('high'));
    await at.choose('effort');
    const rows = await at.rows();
    expect(rows[0]!.meta).toBe('the model decides');
    expect(rows.filter(row => row.current).map(row => row.label)).toEqual(['high']);
    await at.choose('medium');
    expect(manager.getConfig().model_efforts?.default?.thinker).toBe('medium');
    expect(manager.getConfig().reasoning_effort).toBe('medium');
  });

  it('is not asked for a model without levels', async () => {
    answer(() => ({ models: [{ name: 'plain-model', capabilities: ['tools'] }] }));
    const at = walk(modelPage({ registry }, 'service'));
    await vi.waitFor(async () => expect(await at.ids()).toContain('model:plain-model'));
    await at.choose('model:plain-model');
    expect(at.close).toHaveBeenCalledOnce();
    expect(manager.getConfig().service_model).toBe('plain-model');
    expect(manager.getConfig().model_efforts ?? null).toBeNull();
  });
});

describe('the models of a single endpoint', () => {
  it('say in the conversation when nothing is known about their tools', async () => {
    answer(() => ({ data: [{ id: 'silent' }] }));
    await manager.setValues({ provider: 'openai-responses', api_key: 'test-key' });
    const at = walk(modelPage({ registry }, 'ally'));
    await at.choose('model:silent');
    expect(at.close).toHaveBeenCalledOnce();
    expect(at.reports).toEqual([expect.stringContaining('Tool support is unverified')]);
    expect(at.notices).toEqual([]);
  });

  it('are sorted, start on the one in use, and close once one is chosen', async () => {
    answer(url => url.endsWith('/api/show') ? { capabilities: ['tools'] } : { models: [{ name: 'zeta', size: 4096 }, { name: 'alpha' }] });
    await manager.setValues({ model: 'zeta' });
    const at = walk(modelPage({ registry }, 'ally'));
    expect(await at.page()).toMatchObject({ title: 'Primary model', selected: 'model:zeta' });
    expect((await at.rows()).slice(0, 2)).toMatchObject([
      { id: 'model:alpha', current: false }, { id: 'model:zeta', current: true, meta: '4 KB' },
    ]);
    await at.choose('model:alpha');
    expect(manager.getConfig().model).toBe('alpha');
    expect(at.close).toHaveBeenCalledOnce();
  });

  it('are the same page as those of several', async () => {
    answer(url => url.includes('second.test') ? { data: [{ id: 'alpha' }] } : { models: [{ name: 'alpha', capabilities: ['tools'] }] });
    await manager.setValues({ model: 'alpha' });
    const one = walk(modelPage({ registry }, 'ally'));
    const alone = await one.ids();
    await manager.setValues({ model_connections: two });
    const several = walk(modelPage({ registry }, 'ally'));
    await vi.waitFor(async () => expect(await several.ids()).toEqual(alone));
    expect(await several.title()).toBe(await one.title());
  });

  it('say which server failed, and can be asked for again or named', async () => {
    const respond = vi.fn(async (): Promise<Response> => { throw new Error('offline'); });
    vi.stubGlobal('fetch', respond);
    const at = walk(modelPage({ registry }, 'service'));
    expect(await at.page()).toMatchObject({ text: `Could not reach ${manager.getConfig().endpoint}: offline` });
    expect(await at.ids()).toEqual(expect.arrayContaining(['manual', 'retry']));
    respond.mockImplementation(async () => Response.json({ models: [{ name: 'back-again' }] }));
    await at.choose('retry');
    expect(await at.ids()).toContain('model:back-again');
    expect(await at.ids()).not.toContain('retry');
  });

  it('are asked about as a backup too when they are not listed', async () => {
    answer(() => ({ data: [{ id: 'shared', capabilities: ['tools'] }] }));
    await manager.setValues({ provider: 'openai-compat', model: 'shared', model_connections: two });
    const at = walk(modelPage({ registry }, 'ally'));
    await vi.waitFor(async () => expect(await at.ids()).toContain('model:shared'));
    await at.choose('model:shared', 'backups:local', 'add:second', 'manual');
    await at.type('mistyped');
    expect(await at.title()).toBe('Use "mistyped" anyway?');
    await at.choose('confirm');
    expect(await at.row('backup:second')).toMatchObject({ meta: 'mistyped' });
  });

  it('can be one that is not listed, which is asked about once', async () => {
    answer(url => url.endsWith('/api/show') ? { capabilities: ['tools'] } : { models: [{ name: 'alpha' }] });
    const at = walk(modelPage({ registry }, 'ally'));
    await at.choose('manual');
    await at.type('unlisted');
    expect(await at.title()).toBe('Use "unlisted" anyway?');
    await at.choose('cancel');
    expect((await at.draft())?.fields.value?.text).toBe('unlisted');
    expect(manager.getConfig().model).not.toBe('unlisted');
    await at.type('unlisted');
    await at.choose('confirm');
    expect(manager.getConfig().model).toBe('unlisted');
    expect(at.close).toHaveBeenCalledOnce();
  });

  it.each<[string, string[], (at: ReturnType<typeof walk>) => Promise<unknown>]>([
    ['Model name', ['manual'], at => at.type('plain')],
    ['Reasoning effort', ['model:gpt-oss:20b'], at => at.start('high')],
    ['Use "absent" anyway?', ['manual', 'absent'], at => at.start('confirm')],
  ])('stay as they are when Esc stops the check that "%s" led to', async (title, [row, name], start) => {
    let checking: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, { signal }: RequestInit) => {
      if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'plain' }, { name: 'gpt-oss:20b' }] });
      if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['tools', 'thinking'] });
      checking = signal!;
      return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    }));
    const before = manager.getConfig().model;
    const at = walk(modelPage({ registry }, 'ally'));
    await at.choose(row!);
    if (name) await at.type(name);
    expect(await at.title()).toBe(title);
    const started = start(at);
    await vi.waitFor(() => expect(checking).toBeDefined());
    at.back();
    await started;
    expect(await at.title()).toBe(title);
    expect(checking!.aborted).toBe(true);
    expect(manager.getConfig().model).toBe(before);
    expect(at.notices).toEqual([]);
  });
});
