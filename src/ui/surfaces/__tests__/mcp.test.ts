import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as paths from '@config/paths.js';
import { MCPServerManager } from '@mcp/MCPServerManager.js';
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
  expect(await at.page()).toMatchObject({ text: expect.stringContaining('No servers yet') });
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
  expect(await at.page()).toMatchObject({ title: 'MCP servers', text: expect.stringContaining('No servers yet') });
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

it('leaves plugin servers to their plugin, refuses duplicates and keeps an unreadable profile', async () => {
  manager.addPluginServers('example', { demo: { transport: 'http', url: 'https://example.test' } });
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
