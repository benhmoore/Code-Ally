/** `/config` and `/model`, down to the profile on disk. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigManager } from '@services/ConfigManager.js';
import { listProviderModels, probeModelCapabilities } from '@llm/ProviderAdapter.js';
import { ActivityEventType } from '@shared/index.js';
import { agree, commandSession } from './helpers/commandSession.js';
import { resultText } from './helpers/resultText.js';

vi.mock('@config/paths.js', async original => ({
  ...(await original<object>()),
  getBaseConfigFile: () => '/nonexistent/ally-config-ux-base.json',
}));
vi.mock('@llm/ProviderAdapter.js', async original => ({
  ...(await original<object>()), listProviderModels: vi.fn(), probeModelCapabilities: vi.fn(),
}));

describe('settings and models', () => {
  let directory: string;
  let manager: ConfigManager;
  let session: ReturnType<typeof commandSession>;
  const applied = vi.fn();
  const notified = vi.fn();
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ally-config-ux-'));
    manager = new ConfigManager(join(directory, 'config.json'));
    session = commandSession({
      config_manager: manager,
      agent: { applyConfigUpdates: applied, getModelIdentityChangeBlock: () => null },
    });
    session.registry.registerInstance('activity_stream', session.activityStream);
    session.activityStream.subscribe(ActivityEventType.CONFIG_UPDATED, notified);
    vi.mocked(listProviderModels).mockResolvedValue({ supported: true, models: [{ name: 'coding-model' }, { name: 'saved-model' }] });
    vi.mocked(probeModelCapabilities).mockResolvedValue({ tools: 'supported', images: 'supported', fromCache: true });
  });
  afterEach(async () => {
    vi.resetAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('shows a compact overview, one setting with its default, and no secrets', async () => {
    const { run } = session;
    manager.applyRuntimeOverrides({ api_key: 'private-provider-secret' });
    const overview = resultText(await run('/config show'));
    expect(overview.split('\n').length).toBeLessThan(40);
    expect(overview).toContain('/config show all');
    const detail = resultText(await run('/config show context_size'));
    expect(detail).toContain('32768');
    expect(detail).toContain('whole number');
    expect(detail).toContain('/config set context_size=');
    const secret = resultText(await run('/config show api_key'));
    expect(secret).toContain('Current: set');
    expect(secret).not.toContain('private-provider-secret');
    expect(secret).not.toContain('/config set api_key');
  });

  it('validates numbers before saving and applies a small context once, with advice', async () => {
    const { run } = session;
    expect(resultText(await run('/config set context_size=0'))).toContain('at least 1');
    expect(manager.getConfig().context_size).toBe(32768);
    expect(applied).not.toHaveBeenCalled();
    const changed = resultText(await run('/config set context_size=16384'));
    expect(changed).toContain('Context size set to 16384');
    expect(changed).toContain('stress testing');
    expect(manager.getConfig().context_size).toBe(16384);
    expect(applied).toHaveBeenCalledExactlyOnceWith({ context_size: 16384 });
    expect(notified).toHaveBeenCalledOnce();
  });

  it('suggests the setting that was meant, without its value', async () => {
    manager.applyRuntimeOverrides({ api_key: 'credential-never-print', search_api_key: 'another-private-key' });
    const refused = resultText(await session.run('/config set api=wrong'));
    expect(refused).toContain('No setting "api". Did you mean api_key');
    expect(refused).not.toMatch(/credential-never-print|another-private-key|wrong/);
    for (const input of ['/config set temperatrue=1', '/config show temperatrue', '/config reset temperatrue']) {
      expect(await session.run(input)).toEqual({ kind: 'error', message: 'No setting "temperatrue". Did you mean temperature?' });
    }
  });

  it('resets the encrypted search key to nothing rather than to the word null', async () => {
    const save = vi.fn(async (_key: string | null) => {});
    session.registry.registerInstance('integration_store', {
      getSettings: async () => ({ searchProvider: 'brave', searchAPIKey: 'private-search' }),
      setSearchAPIKey: save,
      saveSettings: vi.fn(async () => {}),
    } as never);
    await session.confirm('/config reset search_api_key');
    expect(save).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('says that a search key was saved once it is, and keeps the old one when storage fails', async () => {
    const settings = { searchProvider: 'brave', searchAPIKey: 'old-search-key', searchCount: 0 };
    const persisted: string[] = [];
    const saveSettings = vi.fn(async () => { persisted.push(settings.searchAPIKey); });
    session.registry.registerInstance('integration_store', {
      getSettings: () => ({ ...settings }),
      setSearchProvider: (value: string) => { settings.searchProvider = value; settings.searchAPIKey = ''; },
      setSearchAPIKey: (value: string) => { settings.searchAPIKey = value; },
      saveSettings,
    } as never);
    expect(await session.run('/config set search_api_key=UX-FAKE-CANARY')).toEqual({ kind: 'notice', text: 'Search API key saved' });
    expect(persisted).toEqual(['UX-FAKE-CANARY']);
    saveSettings.mockRejectedValueOnce(new Error('fixture storage denied'));
    expect(resultText(await session.run('/config set search_api_key=not-committed'))).toContain('fixture storage denied');
    expect(settings.searchAPIKey).toBe('UX-FAKE-CANARY');
  });

  it('asks before a new search provider deletes the key of the old one', async () => {
    const setSearchProvider = vi.fn();
    session.registry.registerInstance('integration_store', {
      getSettings: () => ({ searchProvider: 'brave', searchAPIKey: 'private-search' }), setSearchProvider, saveSettings: vi.fn(async () => {}),
    } as never);
    const effect = 'The saved search API key is deleted, because it is for Brave Search.';
    expect(await session.run('/config set search_provider=serper')).toMatchObject({ question: { question: 'Change the search provider?', effect } });
    expect(await session.run('/config reset search_provider')).toMatchObject({ question: { effect: expect.stringContaining(effect) } });
    expect(setSearchProvider).not.toHaveBeenCalled();
    await session.confirm('/config set search_provider=serper');
    expect(setSearchProvider).toHaveBeenCalledExactlyOnceWith('serper');
    expect(await session.run('/config set search_provider=brave')).not.toHaveProperty('question');
  });

  it('does not ask to reset what is at its default', async () => {
    expect(await session.run('/config reset theme')).toEqual({ kind: 'notice', text: 'Theme is at its default already' });
  });

  it('says where to enter the key that a search provider needs, not a command to type it in', async () => {
    session.registry.registerInstance('integration_store', {
      getSettings: () => ({ searchProvider: 'none', searchAPIKey: null }), setSearchProvider: vi.fn(), saveSettings: vi.fn(async () => {}),
    } as never);
    const said = resultText(await session.run('/config set search_provider=brave'));
    expect(said).toContain('enter in `/config` under Search API key');
    expect(said).not.toContain('search_api_key=');
  });

  it('says that settings are saved when they could not be applied, and still tells the terminal', async () => {
    applied.mockImplementation(() => { throw new Error('runtime refused update'); });
    const result = await session.run('/config set context_size=65536');
    expect(manager.getConfig().context_size).toBe(65536);
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining('Settings saved, but could not be applied') });
    expect(notified).toHaveBeenCalledOnce();
    expect(notified.mock.calls[0]![0].data).toEqual({ context_size: 65536 });
  });

  it('applies the same value again when that failed the first time', async () => {
    applied.mockImplementationOnce(() => { throw new Error('first activation failed'); });
    await session.run('/config set context_size=65536');
    expect(await session.run('/config set context_size=65536')).toEqual({ kind: 'notice', text: 'Context size set to 65536' });
    expect(applied).toHaveBeenCalledTimes(2);
    expect(applied).toHaveBeenLastCalledWith({ context_size: 65536 });
  });

  it('says that defaults are saved when they could not be applied', async () => {
    await manager.setValue('context_size', 65536);
    applied.mockImplementation(() => { throw new Error('runtime refused update'); });
    await expect(session.confirm('/config reset')).rejects.toThrow('Defaults saved, but could not be applied');
    expect(manager.getConfig().context_size).toBe(32768);
    expect(notified).toHaveBeenCalledOnce();
  });

  it('chooses a model that is listed without asking, and applies it once', async () => {
    expect(await session.run('/model coding-model')).toEqual({ kind: 'notice', text: 'Primary model set to coding-model' });
    expect(manager.getConfig().model).toBe('coding-model');
    expect(probeModelCapabilities).toHaveBeenCalledOnce();
    expect(applied).toHaveBeenCalledExactlyOnceWith({ model: 'coding-model' });
    expect(notified).toHaveBeenCalledOnce();
  });

  it('keeps a chosen model that could not be applied', async () => {
    applied.mockImplementation(() => { throw new Error('client unavailable'); });
    expect(resultText(await session.run('/model saved-model'))).toContain('Model saved, but could not be applied');
    expect(manager.getConfig().model).toBe('saved-model');
    expect(notified.mock.calls.map(([event]) => event.data)).toEqual([{ model: 'saved-model' }]);
  });

  it('asks once about a model that may not be there', async () => {
    const asked = await session.run('/model qwen4');
    expect(asked).toMatchObject({ question: { question: 'Use "qwen4" anyway?', effect: expect.stringContaining('does not list a model with this name') } });
    expect(manager.getConfig().model).not.toBe('qwen4');
    expect(resultText(await agree(asked))).toContain('qwen4');
    expect(manager.getConfig().model).toBe('qwen4');

    vi.mocked(listProviderModels).mockResolvedValue({ supported: true, models: [], error: 'connection refused' });
    expect(await session.run('/model qwen4')).toMatchObject({ question: { effect: expect.stringMatching(/^Could not reach http.*: connection refused\.$/) } });
  });

  it.each([['/model', 'ally'], ['/model primary', 'ally'], ['/model background', 'service'], ['/model vision', 'vision']])(
    '%s opens the picker for its kind of work', async (input, role) => {
      expect(await session.run(input)).toEqual({ kind: 'open', surface: { kind: 'model', role } });
    });
});
