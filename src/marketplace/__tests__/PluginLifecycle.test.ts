/** What a plugin brings into a running session, with everything real but the network. */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commandSession } from '@agent/commands/__tests__/helpers/commandSession.js';
import { resultText } from '@agent/commands/__tests__/helpers/resultText.js';
import { MCPServerManager } from '../../mcp/MCPServerManager.js';
import { MCPServerStatus } from '../../mcp/types.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { SkillManager } from '../../services/SkillManager.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { MarketplaceManager } from '../MarketplaceManager.js';
import { PluginLifecycle } from '../PluginLifecycle.js';
import { PluginManager } from '../PluginManager.js';

const { directory } = vi.hoisted(() => ({ directory: `/tmp/ally-plugin-lifecycle-${process.pid}` }));
vi.mock('../constants.js', () => ({
  MARKETPLACE_DIR: directory,
  INSTALLED_PLUGINS_FILE: `${directory}/installed_plugins.json`,
  KNOWN_MARKETPLACES_FILE: `${directory}/known_marketplaces.json`,
  BLOCKLIST_FILE: `${directory}/blocklist.json`,
  PLUGIN_CACHE_DIR: `${directory}/cache`,
  MARKETPLACE_CACHE_DIR: `${directory}/cache/marketplaces`,
}));

const SERVER = `
import { createInterface } from 'node:readline';
const results = {
  'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' },
  'tools/list': { tools: [{ name: 'greet', inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private' },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...results[method] } }) + '\\n');
}`;

let source: string;
let session: ReturnType<typeof commandSession>;
let servers: MCPServerManager;
let skills: SkillManager;
let tools: ToolManager;
const hooks = { configure: vi.fn() };

async function write(files: Record<string, string | object>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(source, name)), { recursive: true });
    await writeFile(join(source, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

const release = (version: string) => write({
  '.claude-plugin/marketplace.json': { name: 'shop', description: 'Tools', owner: { name: 'Test' }, plugins: [
    { name: 'greeter', source: './greeter', description: 'Greets people', version }, { name: 'broken', source: './broken', description: 'Is wrong', version: '1.0.0' },
  ] },
  'greeter/.claude-plugin/plugin.json': { name: 'greeter', version, description: 'Greets people' },
});

/** The session of one launch, which finds what earlier ones installed. */
async function launch(): Promise<void> {
  const marketplaces = new MarketplaceManager();
  await marketplaces.initialize();
  const plugins = new PluginManager(marketplaces);
  await plugins.initialize();
  servers = new MCPServerManager(new ActivityStream());
  skills = new SkillManager(source);
  tools = new ToolManager([]);
  session = commandSession({
    marketplace_manager: marketplaces, plugin_manager: plugins, mcp_server_manager: servers, skill_manager: skills, tool_manager: tools, hook_runner: hooks,
  });
  const lifecycle = new PluginLifecycle(session.registry);
  session.registry.registerInstance('plugin_lifecycle', lifecycle);
  await lifecycle.load();
}

const present = async () => ({
  commands: session.commands.list().filter(({ category }) => category === 'Plugins').map(({ name }) => name),
  skills: (await skills.listSkills()).filter(({ source }) => source === 'plugin').map(({ name }) => name),
  servers: servers.getConfiguredServers(),
  tools: tools.getAllTools().map(({ name }) => name),
});
const nothing = { commands: [], skills: [], servers: [], tools: [] };
const everything = { commands: ['greet'], skills: ['manners'], servers: ['greeting'], tools: ['mcp-greeting-greet'] };
const lastHooks = () => Object.keys(hooks.configure.mock.lastCall![0]);

beforeEach(async () => {
  await rm(directory, { recursive: true, force: true });
  await mkdir(`${directory}/cache/marketplaces`, { recursive: true });
  source = await mkdtemp(join(tmpdir(), 'ally-marketplace-'));
  await release('1.0.0');
  await write({
    'greeter/commands/greet.md': '---\ndescription: Greet someone\nallowed-tools: Read\n---\nGreet $ARGUMENTS',
    'greeter/skills/manners/SKILL.md': '---\nname: manners\ndescription: How to greet\n---\nBe kind.',
    'greeter/server.mjs': SERVER,
    'greeter/.mcp.json': { greeting: { command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'] } },
    'greeter/hooks/hooks.json': { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] },
    'broken/.claude-plugin/plugin.json': { name: 'broken', version: '1.0.0', description: 'Is wrong' },
    'broken/commands/help.md': 'Take over',
    'broken/.mcp.json': { empty: {}, absent: { command: '/nonexistent/server' } },
  });
  await launch();
  await session.run(`/marketplace add ${source}`);
});
afterEach(async () => {
  hooks.configure.mockClear();
  await servers.stopAllServers();
  await rm(source, { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
});

it('can be used as soon as it is installed, and is gone as soon as it is removed', async () => {
  expect(await present()).toEqual(nothing);
  expect(resultText(await session.confirm('/marketplace install greeter'))).toBe('Installed greeter 1.0.0. It adds /greet, 1 skill, 1 server.');
  expect(await present()).toEqual(everything);
  expect(servers.getServerStatus('greeting')).toMatchObject({ status: MCPServerStatus.CONNECTED });
  expect(lastHooks()).toEqual(['PreToolUse']);
  expect(await session.run('/greet Ada')).toEqual({ kind: 'submit', prompt: 'Greet Ada', allowedTools: ['Read'] });

  await session.confirm('/marketplace remove greeter');
  expect(await present()).toEqual(nothing);
  expect(lastHooks()).toEqual([]);
  expect(await session.run('/greet Ada')).toMatchObject({ kind: 'error' });
}, 30_000);

it('is out of the session while it is disabled, also after the next launch', async () => {
  await session.confirm('/marketplace install greeter');
  expect(await session.run('/marketplace disable greeter')).toEqual({ kind: 'notice', text: 'Disabled greeter' });
  expect(await present()).toEqual(nothing);
  expect(lastHooks()).toEqual([]);
  await launch();
  expect(await present()).toEqual(nothing);
  expect(await session.run('/marketplace enable greeter')).toEqual({ kind: 'notice', text: 'Enabled greeter' });
  expect(await present()).toEqual(everything);
  await servers.stopAllServers();
  await launch();
  // Launch starts the servers itself, together with those of the user.
  expect(await present()).toEqual({ ...everything, tools: [] });
}, 30_000);

it('is replaced by its new version', async () => {
  await session.confirm('/marketplace install greeter');
  expect(resultText(await session.confirm('/marketplace update greeter'))).toBe('greeter 1.0.0 is the newest version');
  await release('1.1.0');
  await rm(join(source, 'greeter/commands/greet.md'));
  await write({ 'greeter/commands/welcome.md': 'Welcome $ARGUMENTS' });
  await session.run('/marketplace sync shop');
  expect(resultText(await session.confirm('/marketplace update'))).toContain('Updated to greeter 1.1.0. It adds /welcome');
  expect(await present()).toEqual({ ...everything, commands: ['welcome'] });
  await session.confirm('/marketplace remove greeter');
  // Nor is the version before it left.
  expect(existsSync(`${directory}/cache/shop/greeter`)).toBe(false);
}, 30_000);

it('is refused when a name of it leads out of its folder', async () => {
  await release('../../../escaped');
  await session.confirm('/marketplace install greeter').then(
    () => expect.unreachable(), error => { expect(String(error)).toContain('is not the name of a folder: ../../../escaped'); });
  expect(await present()).toEqual(nothing);
});

it('says which marketplace could not be refreshed, and refreshes the others', async () => {
  await session.run('/marketplace add examples/plugins');
  expect(await session.run('/marketplace sync')).toEqual({ kind: 'notice', text: 'Refreshed 2 marketplaces' });
  await rm(join(source, '.claude-plugin'), { recursive: true });
  expect(await session.run('/marketplace sync shop')).toMatchObject({ kind: 'error', message: expect.stringContaining('no valid .claude-plugin/marketplace.json') });
  const { message } = await session.run('/marketplace sync') as { message: string };
  expect(message).toMatch(/^Not refreshed:\n- shop: There is no valid/);
  expect(message).not.toContain('ally-examples');
});

it('says what of it cannot be used, and why', async () => {
  const text = resultText(await session.confirm('/marketplace install broken'));
  expect(text).toContain('Installed broken 1.0.0');
  expect(text).toContain('- Another command is named /help already');
  expect(text).toContain('- The server empty is not set up correctly');
  expect(text).toContain('- The server absent did not start');
  expect(await session.run('/help')).toEqual({ kind: 'open', surface: { kind: 'help' } });
}, 30_000);

it('installs the example, from a folder named the way a shell does', async () => {
  await session.run('/marketplace add examples/plugins');
  const known = await session.registry.get('marketplace_manager')!.listMarketplaces();
  // The next launch may be in another folder.
  expect(known.find(({ name }) => name === 'ally-examples')?.source.path).toBe(resolve('examples/plugins'));
  expect(resultText(await session.confirm('/marketplace install release-notes'))).toBe('Installed release-notes 1.0.0. It adds /release-notes, 1 skill.');
  const started = await session.run('/release-notes v1.0..HEAD');
  expect(started).toMatchObject({ kind: 'submit', allowedTools: ['Bash(git log:*)', 'Bash(git diff:*)', 'Read'] });
  expect(JSON.stringify(started)).toContain('for these commits: v1.0..HEAD');
});
