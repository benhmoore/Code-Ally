import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as paths from '@config/paths.js';
import { MCPServerManager } from '@mcp/MCPServerManager.js';
import { MCPServerStatus } from '@mcp/types.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { mcpPage } from '../mcp.js';
import { contextOf } from './context.js';

let dir: string, file: string, manager: MCPServerManager;
const open = () => walk(mcpPage(contextOf({ mcp_server_manager: manager })));
const saved = async () => JSON.parse(await readFile(file, 'utf8')).servers;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-mcp-'));
  file = join(dir, 'mcp-config.json');
  vi.spyOn(paths, 'getMCPConfigFile').mockReturnValue(file);
  manager = new MCPServerManager(new ActivityStream());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await manager.cleanup();
  await rm(dir, { recursive: true, force: true });
});

it('adds a preset after a review, changes its startup, and removes it after asking', async () => {
  const at = open();
  expect(await at.page()).toMatchObject({ empty: expect.stringContaining('No servers yet'), rows: [] });
  await at.choose('add', 'memory');
  expect(await at.page()).toMatchObject({ title: 'Add "memory"?', text: expect.stringContaining('trust') });
  expect((await at.ids())[0]).toBe('cancel');
  await at.choose('save');
  const list = await at.page();
  expect(list).toMatchObject({ title: 'MCP servers', meta: '0 of 1 connected' });
  await at.choose('server:memory', 'startup');
  expect((await saved()).memory.autoStart).toBe(true);
  expect((await at.row('startup')).label).toBe('Turn off auto-start');
  await at.choose('remove', 'cancel');
  expect(Object.keys(await saved())).toEqual(['memory']);
  await at.choose('remove', 'confirm');
  expect(await at.page()).toMatchObject({ title: 'MCP servers', empty: expect.stringContaining('No servers yet'), rows: [] });
  expect(await saved()).toEqual({});
});

it('says what is wrong with an import and saves nothing', async () => {
  const at = open();
  await at.choose('add', 'import');
  await at.type('{broken');
  expect(await at.problem()).toMatch(/^That is not valid JSON: /);
  await at.type('{}');
  expect(await at.problem()).toBeTruthy();
  expect(await at.title()).toBe('Paste an MCP configuration');
  at.back();
  expect(await at.title()).toBe('Add an MCP server');
  expect(manager.getConfiguredServers()).toEqual([]);
});

it('cancels a connection that waits for someone', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  await manager.addServerConfig('slow', { transport: 'http', url: 'https://slow.test/mcp' });
  const at = open();
  await at.choose('server:slow');
  await at.start('start');
  await vi.waitFor(() => expect(manager.getServerStatus('slow').status).toBe('connecting'));
  at.back();
  expect(await at.title()).toBe('slow');
  expect(await at.problem()).toBeUndefined();
  expect(manager.getServerStatus('slow').status).toBe('disconnected');
});

it('leaves the servers of a project to its file, refuses duplicates and keeps an unreadable profile', async () => {
  await mkdir(join(dir, '.ally'));
  await writeFile(join(dir, '.ally', 'mcp-config.json'), '{"servers":{"demo":{"transport":"http","url":"https://example.test"}}}');
  await manager.loadConfig(dir);
  const at = open();
  await at.choose('server:demo');
  expect(await at.ids()).toEqual(['start']);
  at.back();
  await at.choose('add', 'import');
  await at.type('{"servers":{"demo":{"url":"https://demo.test"}}}');
  expect(await at.problem()).toContain('already exists');
  await at.type('{"servers":{"one":{"url":"https://one.test"},"two":{"url":"https://two.test"}}}');
  expect(await at.title()).toBe('Add 2 servers?');
  await writeFile(file, 'invalid profile');
  await at.choose('save');
  expect(await at.problem()).toBeTruthy();
  expect(manager.getConfiguredServers()).toEqual(['demo']);
  expect(await readFile(file, 'utf8')).toBe('invalid profile');
  await writeFile(file, '{"servers":{}}');
  await at.choose('save');
  expect(Object.keys(await saved())).toEqual(['one', 'two']);
});

it('takes the command that starts a server as it would be typed in a shell', async () => {
  const at = open();
  await at.choose('add', 'custom');
  await at.type('mine');
  await at.type('{"foo":1}');
  expect((await at.draft())?.fields.value?.error).toBe('Enter a URL or the command that starts the server');
  await at.type('TOKEN=x node /tmp/nothing.js --flag "a b"');
  expect(await at.title()).toBe('Add "mine"?');
  expect(await at.page()).toMatchObject({ body: { sections: [{ title: 'mine', rows: [
    { label: 'Command', value: "node /tmp/nothing.js --flag 'a b'" }, { label: 'Environment', value: 'TOKEN' }, { label: 'Settings' },
  ] }] } });
  await at.choose('save');
  expect(await saved()).toEqual({ mine: { transport: 'stdio', command: 'node', args: ['/tmp/nothing.js', '--flag', 'a b'], env: { TOKEN: 'x' } } });
});

it('says once why a server cannot be reached, and keeps what it printed', async () => {
  await manager.addServerConfig('gone', { transport: 'stdio', command: 'node', args: ['/nonexistent/server.js'] });
  const at = open();
  await at.choose('server:gone', 'start');
  expect(await at.page()).toMatchObject({ meta: 'error', text: 'The program "node" ended before it answered. Check its arguments and settings.' });
  expect(await at.problem()).toBeUndefined();
  expect(at.notices).toEqual(['Could not connect to gone']);
  await at.choose('details');
  expect(await at.page()).toMatchObject({ body: { text: expect.stringMatching(/Cannot find module[\s\S]*Version negotiation failed/) } });
});

it('shows what a tool does and takes in full', async () => {
  const description = 'It does a rather long thing. '.repeat(20);
  vi.spyOn(manager, 'getServerStatus').mockReturnValue({ status: MCPServerStatus.CONNECTED, toolCount: 1 });
  vi.spyOn(manager, 'getDiscoveredTools').mockReturnValue([{ name: 'search', description, inputSchema: {
    type: 'object', required: ['query'], properties: { query: { type: 'string', description: 'What to look for' }, limit: { type: 'number' }, order: { enum: ['new', 'old'] } },
  } }]);
  await manager.addServerConfig('tools', { transport: 'http', url: 'https://tools.test/mcp' });
  const at = open();
  await at.choose('server:tools', 'tools', 'search');
  expect(await at.page()).toMatchObject({ kind: 'report', title: 'search', body: { markdown: [
    description, '', '**Arguments**', '', '- **query** (string): What to look for', '- **limit** (number, optional)', '- **order** (one of new, old, optional)',
  ].join('\n') } });
});

it.each([
  [{ transport: 'http', url: 5 }, 'This type of server needs a URL'],
  [{ transport: 'stdio' }, 'Enter a URL or the command that starts the server'],
  [{ transport: 'sse', url: 'https://old.test' }, 'A server of type "sse" cannot be used. The types are stdio and http'],
])('says what a server of the profile lacks: %j', async (config, reason) => {
  await writeFile(file, JSON.stringify({ servers: { odd: config } }));
  await manager.loadConfig();
  const at = open();
  await at.choose('server:odd', 'start');
  expect(await at.page()).toMatchObject({ meta: 'error', text: reason });
});
