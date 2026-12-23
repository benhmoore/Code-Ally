import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { route } from '@config/modelConnections.js';
import { ConfigManager } from '@services/ConfigManager.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { addConnectionPage, connectionsPage, roleModelsPage } from '../connections.js';
import { modelPage } from '../model.js';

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

it('adds an endpoint with a hidden key, then uses one of its models in the background', async () => {
  answer(url => url.includes('localhost') ? { models: [] } : { data: [{ id: 'remote-model' }] });
  const at = walk(connectionsPage({ registry }), addConnectionPage({ registry }));
  await at.type('not a name');
  expect(await at.problem()).toContain('Use a new name');
  await at.type('remote');
  await at.choose('openai-compat');
  await at.type('https://user:secret@remote.test');
  expect(await at.problem()).toContain('without credentials');
  await at.type('https://remote.test');
  await at.choose('key');
  expect(await at.page()).toMatchObject({ kind: 'form', field: { secret: true } });
  await at.type('hidden-key');
  const review = await at.page();
  expect(review).toMatchObject({ title: 'Add "remote"?' });
  expect(JSON.stringify(review)).not.toContain('hidden-key');
  await at.choose('save');
  expect(await at.title()).toBe('Model connections');
  await vi.waitFor(async () => expect((await at.row('connection:remote')).meta).toContain('1 model'));
  await at.choose('connection:remote', 'service', 'model:remote-model', 'remote');
  expect(await at.title()).toBe('Reasoning effort');
  await at.choose((await at.ids())[0]!);
  const chosen = route(manager.getConfig(), 'service');
  expect(chosen.model).toBe('remote-model');
  expect(chosen.preferred.api_key).toBe('hidden-key');
  expect(manager.getConfig().endpoint).toContain('localhost');
});

it('saves a list of backups only when it is asked to', async () => {
  answer(() => ({ data: [{ id: 'shared', capabilities: ['tools'] }] }));
  await manager.setValues({
    provider: 'openai-compat', model: 'shared',
    model_connections: {
      primary: 'local',
      others: [{ name: 'second', endpoint: 'https://second.test', provider: 'openai-compat', api_key: null }],
      allyFallbacks: [], serviceFallbacks: [],
    },
  });
  const at = walk(roleModelsPage({ registry }, 'ally'));
  await vi.waitFor(async () => expect((await at.row('model:shared')).meta).toBe('local, second'));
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

it('says where images go before it uses a vision model, and can go back to the primary one', async () => {
  answer(() => ({ models: [{ name: 'text-only', capabilities: ['tools'] }, { name: 'observer', capabilities: ['vision'] }] }));
  const at = walk(roleModelsPage({ registry }, 'vision'));
  await vi.waitFor(async () => expect(await at.ids()).toContain('model:observer'));
  expect(await at.ids()).not.toContain('model:text-only');
  await at.choose('model:observer');
  expect(await at.page()).toMatchObject({ text: expect.stringContaining('2,000 characters') });
  const [first] = await at.rows();
  expect(first!.detail).toBe(manager.getConfig().endpoint);
  await at.choose(first!.id);
  expect(manager.getConfig().model_connections?.vision?.model).toBe('observer');
  await at.choose('native');
  expect(manager.getConfig().model_connections?.vision).toBeUndefined();
});

describe('reasoning effort', () => {
  it('starts with the default of the model and marks the level in use', async () => {
    answer(() => ({ data: [{ id: 'thinker' }, { id: 'plain', capabilities: ['tools'] }] }));
    await manager.setValues({
      provider: 'openai-compat', model: 'thinker', reasoning_effort: 'medium', model_efforts: { default: { thinker: 'high' } },
    });
    const at = walk(roleModelsPage({ registry }, 'ally'));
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
    const at = walk(roleModelsPage({ registry }, 'service'));
    await vi.waitFor(async () => expect(await at.ids()).toContain('model:plain-model'));
    await at.choose('model:plain-model', 'default');
    expect(manager.getConfig().service_model).toBe('plain-model');
    expect(manager.getConfig().model_efforts ?? null).toBeNull();
  });
});

describe('the models of a single endpoint', () => {
  it('are sorted, start on the one in use, and close once one is chosen', async () => {
    answer(url => url.endsWith('/api/show') ? { capabilities: ['tools'] } : { models: [{ name: 'zeta', size: 4096 }, { name: 'alpha' }] });
    await manager.setValues({ model: 'zeta' });
    const at = walk(modelPage({ registry }, 'ally'));
    expect(await at.page()).toMatchObject({ title: 'Primary model', selected: 'zeta' });
    expect(await at.rows()).toMatchObject([{ id: 'alpha', current: false }, { id: 'zeta', current: true, meta: '4.0 KB' }]);
    await at.choose('alpha');
    expect(manager.getConfig().model).toBe('alpha');
    expect(at.close).toHaveBeenCalledOnce();
  });

  it('say which server failed and what to do about it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection refused'); }));
    const problem = await walk(modelPage({ registry }, 'service')).problem();
    expect(problem).toContain(manager.getConfig().endpoint);
    expect(problem).toContain('/model service <name>');
  });
});
