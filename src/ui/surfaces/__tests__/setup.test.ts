import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '@shared/index.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { nested, page, type ListPage } from '../../pages/page.js';
import { setupPage } from '../setup.js';
import { registryOf } from './context.js';

const models = () => Response.json({ data: [{ id: 'saved-model', capabilities: ['tools'] }] });
let respond: ReturnType<typeof vi.fn>;
beforeEach(() => {
  respond = vi.fn(async () => models());
  vi.stubGlobal('fetch', respond);
});
afterEach(() => { vi.unstubAllGlobals(); });

function setup(overrides: Partial<Config> = {}, services: Record<string, unknown> = {}) {
  const config: Config = {
    ...DEFAULT_CONFIG, provider: 'rapid-mlx', endpoint: 'http://fixture:8888', model: 'saved-model', setup_completed: true, ...overrides,
  };
  const setValues = vi.fn(async (patch: Partial<Config>) => { Object.assign(config, patch); });
  const registry = Object.assign(registryOf({ config_manager: { getConfig: () => ({ ...config }), setValues }, ...services }), {
    registerInstance: vi.fn(),
  });
  return { config, setValues, source: setupPage({ registry }), at: walk(setupPage({ registry })) };
}
type Walk = ReturnType<typeof walk>;
const connect = async (at: Walk, provider = 'rapid-mlx') => {
  await at.choose(provider);
  await at.type((await at.draft())!.fields.endpoint!.text);
  await at.type('');
};
const upToReview = async (at: Walk, { context = '32768', permissions = 'manual' } = {}) => {
  await connect(at);
  await at.choose('model:saved-model', context, permissions);
};

it('reviews what was chosen, and keeps the other settings and the key', async () => {
  const { at, config, setValues } = setup({
    api_key: 'saved-secret', temperature: 0.8, context_size: 65536, service_model: 'titles-model', permission_mode: 'allow-all',
  });
  await upToReview(at, { context: '65536', permissions: 'allow-all' });
  const review = await at.page();
  expect(review).toMatchObject({ title: 'Setup', meta: '6 of 6 · Review', facts: expect.arrayContaining([
    { label: 'API key', value: 'set' }, { label: 'Context size', value: '65,536 tokens' },
  ]) });
  expect(JSON.stringify(review)).not.toContain('saved-secret');
  expect(setValues).not.toHaveBeenCalled();
  await at.choose('save');
  expect(setValues).toHaveBeenCalledOnce();
  expect(config).toMatchObject({
    endpoint: 'http://fixture:8888', api_key: 'saved-secret', model: 'saved-model', context_size: 65536,
    temperature: 0.8, service_model: 'titles-model', permission_mode: 'allow-all', setup_completed: true,
  });
  expect(at.notices).toEqual(['Ready with saved-model']);
  expect(at.close).toHaveBeenCalledOnce();
});

it('shows the address in use, and the usual one of every other kind of server', async () => {
  const { rows } = await setup().at.page() as ListPage;
  expect(rows.map(({ id, label }) => [id, label])).toEqual([
    ['ollama', 'Ollama'],
    ['rapid-mlx', 'Rapid-MLX'],
    ['openai-responses', 'OpenAI'],
    ['openai-compat', 'OpenAI-compatible server'],
    ['anthropic', 'Anthropic'],
  ]);
  const detail = (id: string) => rows.find(row => row.id === id)?.detail;
  expect(detail('rapid-mlx')).toBe('http://fixture:8888');
  expect(detail('ollama')).toBe('http://localhost:11434');
});

it('names the address that did not answer and keeps what was typed', async () => {
  respond.mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }));
  const { at } = setup();
  await at.choose('rapid-mlx');
  await at.type('http://fixture:9999');
  await at.type('typed-key');
  expect(await at.problem()).toBe('Could not reach http://fixture:9999: connection refused');
  expect((await at.draft())!.fields).toMatchObject({ endpoint: { text: 'http://fixture:9999' }, key: { text: 'typed-key' } });
  await at.type('typed-key');
  expect(await at.page()).toMatchObject({ meta: '3 of 6 · Model' });
});

it('does not send a saved key to another address', async () => {
  const { at } = setup({ api_key: 'saved-secret' });
  await at.choose('rapid-mlx');
  await at.type('http://elsewhere:8888');
  await at.type('');
  expect(await at.page()).toMatchObject({ meta: '3 of 6 · Model' });
  expect(JSON.stringify(respond.mock.calls)).not.toContain('saved-secret');
});

it('refuses a model without tools, and asks about one that does not say', async () => {
  respond.mockImplementation(async () => Response.json({ data: [{ id: 'no-tools', capabilities: ['vision'] }, { id: 'silent' }] }));
  const { at } = setup();
  await connect(at);
  await at.choose('model:no-tools');
  expect(await at.problem()).toBe('no-tools does not support tools. Choose another model.');
  await at.choose('model:silent');
  expect(await at.title()).toBe('Use "silent" anyway?');
  expect((await at.ids())[0]).toBe('cancel');
  await at.choose('confirm');
  expect(await at.page()).toMatchObject({ meta: '4 of 6 · Context size' });
});

it('takes a name when the server lists nothing', async () => {
  respond.mockImplementation(async () => Response.json({ data: [] }));
  const { at } = setup();
  await connect(at);
  await at.choose('manual');
  expect(await at.page()).toMatchObject({ title: 'Setup', meta: '3 of 6 · Model' });
  await at.type('typed-model');
  expect(await at.title()).toBe('Use "typed-model" anyway?');
});

it('asks the server only once when Auto is chosen', async () => {
  const { at, setValues } = setup();
  await upToReview(at, { permissions: 'auto' });
  await at.choose('save');
  expect(respond).toHaveBeenCalledTimes(1);
  expect(setValues).toHaveBeenCalledWith(expect.objectContaining({ permission_mode: 'auto' }));
});

it('stops connecting on Esc and ignores an answer that comes later', async () => {
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  respond.mockImplementation((_url, options) => {
    signal = options.signal;
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  const { at, setValues } = setup();
  await at.choose('rapid-mlx');
  await at.type('http://fixture:8888');
  const connecting = at.type('');
  await vi.waitFor(() => expect(signal).toBeDefined());
  at.back();
  expect(signal.aborted).toBe(true);
  finish(models());
  await connecting;
  expect(await at.page()).toMatchObject({ meta: '2 of 6 · Server' });
  expect(setValues).not.toHaveBeenCalled();
});

it('stops asking about a model on Esc, and then goes back one step at a time', async () => {
  let signal: AbortSignal | undefined;
  respond.mockImplementation((url, options) => {
    if (String(url).endsWith('/api/tags')) return Promise.resolve(Response.json({ models: [{ name: 'saved-model' }] }));
    signal = options.signal;
    return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
  });
  const { at } = setup({ provider: 'ollama' });
  await connect(at, 'ollama');
  await at.start('model:saved-model');
  await vi.waitFor(() => expect(signal).toBeDefined());
  for (const meta of ['3 of 6 · Model', '2 of 6 · Server', '1 of 6 · Provider']) {
    at.back();
    expect(await at.page()).toMatchObject({ meta });
  }
  expect(signal!.aborted).toBe(true);
  expect(at.close).not.toHaveBeenCalled();
  at.back();
  expect(at.close).toHaveBeenCalledOnce();
});

it('stops asking about a model that was typed on Esc', async () => {
  let signal: AbortSignal | undefined;
  respond.mockImplementation((url, options) => {
    if (String(url).endsWith('/api/tags')) return Promise.resolve(Response.json({ models: [] }));
    signal = options.signal;
    return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
  });
  const { at } = setup({ provider: 'ollama' });
  await connect(at, 'ollama');
  await at.choose('manual');
  const asking = at.type('typed-model');
  await vi.waitFor(() => expect(signal).toBeDefined());
  at.back();
  await asking;
  expect(signal!.aborted).toBe(true);
  expect(await at.page()).toMatchObject({ kind: 'form', meta: '3 of 6 · Model' });
  expect(at.notices).toEqual([]);
});

it('finishes a save that has started and reports it once', async () => {
  const { at, setValues } = setup();
  await upToReview(at);
  let finish!: () => void;
  setValues.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await at.start('save');
  at.back();
  finish();
  await vi.waitFor(() => expect(at.notices).toEqual(['Ready with saved-model']));
  expect(setValues).toHaveBeenCalledOnce();
});

it('keeps the choices when they could not be saved', async () => {
  const { at, setValues } = setup();
  await upToReview(at);
  setValues.mockRejectedValueOnce(new Error('disk full'));
  await at.choose('save');
  expect(await at.problem()).toBe('Settings were not saved: disk full');
  await at.choose('save');
  expect(setValues).toHaveBeenCalledTimes(2);
  expect(at.close).toHaveBeenCalledOnce();
});

it('puts settings that are saved to use without saving them again', async () => {
  const setEndpoint = vi.fn().mockImplementationOnce(() => { throw new Error('client unavailable'); });
  const { at, setValues } = setup({}, { model_client: { setEndpoint } });
  await upToReview(at);
  await at.choose('save');
  expect(await at.problem()).toBe('Settings saved, but they are not in use yet: client unavailable');
  await at.choose('save');
  expect(at.close).toHaveBeenCalledOnce();
  expect(setValues).toHaveBeenCalledOnce();
  expect(setEndpoint).toHaveBeenCalledTimes(2);
});

it('says what leaving without a model means, and only then', async () => {
  const fresh = setup({ setup_completed: false, model: null }).at;
  await fresh.page();
  fresh.back();
  expect(await fresh.page()).toMatchObject({ title: 'Leave setup?', text: 'Ally cannot answer until a model is chosen.' });
  expect(fresh.close).not.toHaveBeenCalled();
  await fresh.choose('confirm');
  expect(fresh.close).toHaveBeenCalledOnce();
});

it('goes back to the surface it was opened from', async () => {
  const { source } = setup({ setup_completed: false, model: null });
  const at = walk(page('settings', () => ({
    kind: 'list', title: 'Settings', rows: [{ id: 'setup', label: 'Setup', open: { verb: 'open', page: nested(source) } }],
  })));
  await at.choose('setup');
  expect(await at.title()).toBe('Setup');
  at.back();
  expect(at.close).not.toHaveBeenCalled();
});

it('discovers and saves an OpenAI connection without copying the environment key', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'environment-secret');
  try {
    const { at, config, setValues } = setup();
    await connect(at, 'openai-responses');
    await at.choose('model:saved-model', 'confirm', '32768', 'manual');
    const review = await at.page();
    expect(review).toMatchObject({ facts: expect.arrayContaining([{ label: 'API key', value: 'from OPENAI_API_KEY' }]) });
    expect(JSON.stringify(review)).not.toContain('environment-secret');
    await at.choose('save');
    expect(config).toMatchObject({ provider: 'openai-responses', endpoint: 'https://api.openai.com', api_key: null });
    expect(JSON.stringify(setValues.mock.calls)).not.toContain('environment-secret');
  } finally {
    vi.unstubAllEnvs();
  }
});
