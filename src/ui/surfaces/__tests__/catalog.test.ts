/** The surfaces of what Ally is made of: skills, plugins, instructions, diagnostics, help and settings. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, notice } from '@agent/commands/CommandResult.js';
import { configCommand } from '@agent/commands/ConfigCommand.js';
import { actionNamed } from '@agent/commands/parseArgs.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { settingName } from '@config/metadata.js';
import type { Config } from '@shared/index.js';
import * as paths from '@config/paths.js';
import { writeDebugExport } from '@utils/debugExport.js';
import { openExternal } from '@utils/openExternal.js';
import type { OpenRequest } from '../../pages/page.js';
import { rowLine, rowsInView } from '../../pages/rows.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { configPage } from '../config.js';
import { diagnosticsPage } from '../diagnostics.js';
import { helpPage } from '../help.js';
import { surfacePages } from '../index.js';
import { profileInstructionsPage, projectInstructionsPage } from '../instructions.js';
import { marketplacePage } from '../marketplace.js';
import { skillsPage } from '../skills.js';
import { contextOf } from './context.js';

vi.mock('@utils/openExternal.js', () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock('@utils/debugExport.js', () => ({ writeDebugExport: vi.fn(() => '/exports/file.json') }));

afterEach(() => { vi.restoreAllMocks(); });

it('reads a skill in place and refreshes the list after a reload', async () => {
  const skill = { name: 'example', source: 'project', description: 'Test skill', instructions: 'Use this skill', directory: '/skills/example' };
  const manager = {
    listSkills: vi.fn().mockResolvedValueOnce([skill]).mockResolvedValueOnce([skill]).mockResolvedValue([]),
    getSkill: vi.fn().mockResolvedValue(skill),
    reload: vi.fn(), getSkillCount: () => 0,
  };
  const at = walk(skillsPage(contextOf({ skill_manager: manager })));
  await at.choose('skill:example');
  expect(await at.page()).toMatchObject({ title: 'example', meta: 'project', body: { markdown: 'Test skill\n\nUse this skill' } });
  at.back();
  await at.choose('reload');
  expect(manager.reload).toHaveBeenCalledOnce();
  expect(await at.page()).toMatchObject({ title: 'Skills', empty: 'No skills found.', rows: [] });
});

describe('marketplace', () => {
  const plugin = { pluginKey: 'example@demo', pluginName: 'example', marketplace: 'demo', version: '1', enabled: true };

  it('removes the plugin of the chosen marketplace, after asking', async () => {
    let installed = [plugin];
    const remove = vi.fn(async () => { installed = []; });
    const at = walk(marketplacePage(contextOf({
      plugin_manager: { getInstalledPlugins: () => installed },
      plugin_lifecycle: { find: (key: string) => installed.find(({ pluginKey }) => pluginKey === key), remove },
      marketplace_manager: { listMarketplaces: async () => [] },
    })));
    await at.choose('installed', 'example@demo', 'remove');
    expect(await at.title()).toBe('Remove plugin "example"?');
    await at.choose('cancel');
    expect(remove).not.toHaveBeenCalled();
    await at.choose('remove', 'confirm');
    expect(remove).toHaveBeenCalledWith(plugin);
    expect(at.notices).toEqual(['Removed example']);
  });

  it('warns before it installs and opens what is installed already', async () => {
    const source = { name: 'demo', description: 'Demo plugins', source: { type: 'github', repo: 'a/b' }, plugins: [
      { name: 'example', version: '1' }, { name: 'other', version: '2', description: 'Another' },
    ] };
    const at = walk(marketplacePage(contextOf({
      plugin_manager: { getInstalledPlugins: () => [plugin] },
      marketplace_manager: {
        listMarketplaces: async () => [source],
        listAvailablePlugins: async () => source.plugins.map(entry => ({ ...entry, marketplace: 'demo' })),
      },
    })));
    await at.choose('source:demo');
    expect((await at.row('plugin:example')).meta).toBe('installed · v1');
    await at.choose('plugin:other');
    expect(await at.page()).toMatchObject({ title: 'Install "other" from demo?', text: expect.stringContaining('trust') });
    at.back();
    await at.choose('plugin:example');
    expect(await at.title()).toBe('example');
  });
});

it('checks a marketplace folder where it is typed, before it asks about it', async () => {
  const checkFolder = vi.fn().mockRejectedValueOnce(new Error('Could not read the folder /nonexistent')).mockResolvedValue(undefined);
  const at = walk(marketplacePage(contextOf({
    plugin_manager: { getInstalledPlugins: () => [] },
    marketplace_manager: { listMarketplaces: async () => [], checkFolder },
  })));
  await at.choose('add');
  await at.type('/nonexistent');
  expect(await at.problem()).toBe('Could not read the folder /nonexistent');
  await at.type('/there');
  expect(await at.title()).toBe('Add this marketplace?');
});

describe('instructions', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ally-instructions-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('reads and opens profile instructions without truncating the file', async () => {
    const file = join(dir, 'instructions.md');
    vi.spyOn(paths, 'getProfileInstructionsFile').mockReturnValue(file);
    vi.mocked(openExternal).mockClear();
    const at = walk(profileInstructionsPage(contextOf({})));
    expect((await at.row('view')).unavailable).toBe('not written yet');
    await at.choose('edit');
    expect(openExternal).toHaveBeenCalledWith(file);
    expect(await readFile(file, 'utf8')).toBe('');
    await writeFile(file, 'Use American English.');
    await at.choose('edit');
    expect(openExternal).toHaveBeenCalledTimes(2);
    await at.choose('view');
    expect(JSON.stringify(await at.page())).toContain('Use American English.');
  });

  it('offers what can be done with the project file as it is', async () => {
    const file = join(dir, 'ALLY.md');
    vi.spyOn(paths, 'getProjectInstructionsFile').mockReturnValue(file);
    const before = walk(projectInstructionsPage(contextOf({})));
    expect((await before.rows()).filter(row => !row.unavailable).map(row => row.id)).toEqual(['init']);
    await before.choose('init');
    expect(await before.title()).toBe('Describe this project');
    await writeFile(file, '# Rules');
    const after = walk(projectInstructionsPage(contextOf({})));
    await after.choose('remove', 'cancel');
    expect(await readFile(file, 'utf8')).toBe('# Rules');
  });
});

it('says what a diagnostics file can contain before it is written', async () => {
  const agent = { getLastRequestPreview: () => ({ provider: 'openai', url: 'http://localhost', payload: { messages: ['Hi'] } }) };
  const at = walk(diagnosticsPage(contextOf({ tool_call_history: { getAll: () => [] }, agent }, { agent })));
  expect((await at.rows()).filter(row => row.unavailable).map(row => [row.id, row.unavailable])).toEqual([
    ['calls', 'none yet'], ['errors', 'none yet'], ['agent', 'none yet'],
  ]);
  for (const id of ['dump', 'request']) {
    await at.choose(id);
    expect(await at.page()).toMatchObject({ text: expect.stringContaining('private prompts') });
    await at.choose('cancel');
  }
  expect(writeDebugExport).not.toHaveBeenCalled();
  await at.choose('request', 'confirm');
  expect(writeDebugExport).toHaveBeenCalledExactlyOnceWith('request', expect.objectContaining({ payload: { messages: ['Hi'] } }));
  expect(await at.page()).toMatchObject({ title: 'Save the last model request to a file', body: { markdown: expect.stringContaining('`/exports/file.json`') } });
  at.back();
  expect(await at.title()).toBe('Diagnostics');
});

it('lists the commands of the conversation in front and the keys, and runs none of them', async () => {
  const main = walk(helpPage(contextOf({})));
  expect(await main.ids()).toEqual(expect.arrayContaining(['keys', '/config', '/todo list']));
  expect((await main.rows()).filter(row => row.run)).toEqual([]);
  expect(rowsInView(await main.page(), 'queued').items.length).toBeGreaterThan(0);
  expect(rowsInView(await main.page(), 'pgup').items[0]).toMatchObject({ open: { page: { subject: 'keys' } } });
  await main.choose('keys');
  expect(await main.page()).toMatchObject({ body: { sections: expect.arrayContaining([
    { title: 'Writing a prompt', rows: expect.arrayContaining([{ label: 'shift+tab', value: expect.any(String) }]) },
  ]) } });
  const child = walk(helpPage({ ...contextOf({}), child: true }));
  expect(await child.title()).toBe('Help for this agent');
  expect(await child.ids()).not.toContain('/config');
});

describe('settings', () => {
  const set = actionNamed(configCommand, 'set')!;
  const settingsOf = (changes = {}, services = {}) => contextOf(
    { ...services, config_manager: { getConfig: () => ({ ...DEFAULT_CONFIG, ...changes }), hasKey: () => true, hasConnectionOverrides: () => false } },
    { agent: { getModelIdentityChangeBlock: () => null } },
  );
  const open = async (at: ReturnType<typeof walk>, key: keyof Config) => {
    const page = await at.page();
    const category = page.kind === 'list' && page.rows.find(({ detail }) => detail?.split(', ').includes(settingName(key)));
    await at.choose(category ? category.id : `no category has ${key}`);
  };

  it('never shows a key, and does not repeat it when saving fails', async () => {
    const run = vi.spyOn(set, 'run').mockResolvedValueOnce(failure('Bad value "private-token"')).mockResolvedValue(notice('Saved'));
    const store = { getSettings: async () => ({ searchProvider: 'brave', searchAPIKey: 'old-credential' }) };
    const at = walk(configPage(settingsOf({}, { integration_store: store })));
    await open(at, 'search_api_key');
    expect(await at.row('search_api_key')).toMatchObject({ label: 'Search API key', meta: 'set' });
    await at.choose('search_api_key');
    // Nor does it suggest a command that would leave one in the terminal.
    expect(JSON.stringify(await at.page())).not.toContain('/config set');
    expect(JSON.stringify(await at.page())).not.toContain('old-credential');
    await at.choose('edit');
    expect(await at.page()).toMatchObject({ kind: 'form', fields: [{ secret: true, initial: undefined }] });
    await at.type('private-token');
    expect(await at.problem()).toBe('The key was not saved. Check it and try again.');
    await at.type('private-token');
    expect(run).toHaveBeenLastCalledWith({ 'setting=value': 'search_api_key="private-token"' }, expect.anything());
    expect(at.notices).toEqual(['Saved']);
  });

  it('finds a setting by its name or value, wherever it is kept', async () => {
    const page = await walk(configPage(settingsOf())).page();
    const found = (typed: string) => rowsInView(page, typed).items.map(row => [row.label, rowLine(row, 80).facts]);
    expect(found('temper')).toEqual([['Temperature', 'model default · Model settings']]);
    expect(found('theme').map(([label]) => label)).toEqual(expect.arrayContaining(['Theme', 'Diff display theme']));
    expect(found('setup completed')).toEqual([]);
    expect(rowsInView(page, 'temper').selected?.open?.page.subject).toBe('setting');
  });

  it('starts on the value in use, so that Enter changes nothing', async () => {
    const at = walk(configPage(settingsOf({ show_thinking_in_chat: false })));
    await open(at, 'show_thinking_in_chat');
    await at.choose('show_thinking_in_chat');
    expect(rowsInView(await at.page(), '').selected).toMatchObject({ id: 'false', label: 'Off', current: true });
  });

  it.each([['provider', 'provider'], ['endpoint', 'endpoint'], ['api_key', 'key']] as const)(
    'changes %s on the page of the connection it belongs to', async (key, row) => {
      const at = walk(configPage(settingsOf()));
      await open(at, key);
      await at.choose(key);
      expect(await at.page()).toMatchObject({ title: 'default', selected: row });
      at.back();
      expect(await at.title()).toBe('Model settings');
    });

  it('offers the values of a setting that has a fixed set, with the one in use marked', async () => {
    const run = vi.spyOn(set, 'run').mockResolvedValueOnce(notice('Saved'));
    const at = walk(configPage(settingsOf({ theme: 'dark' })));
    await at.choose('changed', 'theme');
    expect((await at.rows()).map(({ id, current }) => [id, current ?? false])).toEqual([
      ['auto', false], ['dark', true], ['light', false], ['reset', false],
    ]);
    await at.choose('light');
    expect(run).toHaveBeenCalledWith({ 'setting=value': 'theme=light' }, expect.anything());
    await at.choose('reset');
    expect(await at.page()).toMatchObject({ title: 'Reset "Theme"?', text: 'It goes from Dark back to Auto.' });
  });

  it('leads to the surfaces that own model settings and comes back from them', async () => {
    const at = walk(configPage(settingsOf()));
    await at.choose('connections');
    expect(await at.title()).toBe('Model connections');
    at.back();
    expect(await at.title()).toBe('Settings');
    expect(at.close).not.toHaveBeenCalled();
  });

  it('resets only what has changed, and says what else that deletes', async () => {
    const same = walk(configPage(settingsOf()));
    expect((await same.row('reset')).unavailable).toBe('nothing has changed');
    await open(same, 'theme');
    await same.choose('theme');
    expect((await same.row('reset')).unavailable).toBe('it is the default');
    const at = walk(configPage(settingsOf({ theme: 'dark' })));
    await at.choose('reset');
    expect(await at.page()).toMatchObject({ title: 'Reset all settings?', text: expect.stringContaining('keys are deleted') });
  });

  it('says what is wrong with a value where it is typed, and edits it as it is', async () => {
    const run = vi.spyOn(set, 'run').mockResolvedValue(notice('Saved'));
    const at = walk(configPage(settingsOf({ context_size: 32768 })));
    await open(at, 'context_size');
    await at.choose('context_size', 'edit');
    expect(await at.page()).toMatchObject({ fields: [{ initial: '32768' }] });
    await at.type('lots');
    expect((await at.draft())?.fields.value?.error).toBe('Context size must be a number');
    expect(run).not.toHaveBeenCalled();
    await at.type('65536');
    expect(run).toHaveBeenCalledWith({ 'setting=value': 'context_size=65536' }, expect.anything());
  });

  it('starts an unset setting empty instead of with the word for that', async () => {
    const at = walk(configPage(settingsOf({ temperature: undefined })));
    await open(at, 'temperature');
    expect((await at.row('temperature')).meta).toBe('model default');
    await at.choose('temperature', 'edit');
    expect(await at.page()).toMatchObject({ kind: 'form', fields: [{ initial: undefined }] });
  });
});

it('has a page for every surface', () => {
  const requests = [
    { kind: 'sessions' }, { kind: 'model', role: 'ally' }, { kind: 'connections' }, { kind: 'config' }, { kind: 'mcp' },
    { kind: 'marketplace' }, { kind: 'skills' }, { kind: 'memory' }, { kind: 'todos' }, { kind: 'processes' }, { kind: 'schedules' },
    { kind: 'objectives' }, { kind: 'prompts' }, { kind: 'newPrompt' }, { kind: 'rewind' }, { kind: 'undo' },
    { kind: 'projectInstructions' }, { kind: 'profileInstructions' }, { kind: 'diagnostics' }, { kind: 'help' },
    { kind: 'setup' }, { kind: 'project' }, { kind: 'promptEditor' },
    { kind: 'confirm', confirmation: { question: 'Sure?', effect: '', verb: 'Go', run: async () => ({ to: 'close' }) } },
  ] satisfies OpenRequest[];
  const context = contextOf({ config_manager: { getConfig: () => DEFAULT_CONFIG } });
  for (const request of requests) expect(surfacePages(request, context), request.kind).toHaveLength(1);
  // Going straight to adding still leaves the list to go back to.
  expect(surfacePages({ kind: 'mcp', add: true }, context)).toHaveLength(2);
  expect(surfacePages({ kind: 'connections', add: true }, context)).toHaveLength(2);
});
