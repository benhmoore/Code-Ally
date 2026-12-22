import { mount } from './mountMenu.js';
import React from 'react';
import { expect, it, vi } from 'vitest';
import { McpManager, mcpMenu } from '../McpManager.js';
import { ActivityStream } from '@services/ActivityStream.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { MCPServerManager } from '@mcp/MCPServerManager.js';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as paths from '@config/paths.js';

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'ally-mcp-'));
  const file = join(dir, 'mcp-config.json');
  vi.spyOn(paths, 'getMCPConfigFile').mockReturnValue(file);
  const manager = new MCPServerManager(new ActivityStream());
  const registry = { get: (key: string) => (key === 'mcp_server_manager' ? manager : null) } as ServiceRegistry;
  return {
    file,
    manager,
    registry,
    dispose: async () => {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const enter = '\r',
  down = '\x1b[B',
  end = '\x1b[F',
  esc = '\x1b';

it('adds a preset, changes startup, and confirms removal with the keyboard', async () => {
  const { file, registry, dispose } = await setup();
  try {
    const press = mount(<McpManager registry={registry} onClose={vi.fn()} />);
    await press(enter);
    expect(press.frame()).toContain('Add MCP server');
    await press(down);
    await press(enter);
    expect(press.frame()).toContain('Review profile changes');
    await press(end);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('disconnected · memory'));
    await press(enter);
    await press(down);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Turn off auto-start'));
    expect(JSON.parse(await readFile(file, 'utf8')).servers.memory.autoStart).toBe(true);
    await press(end);
    await press(enter);
    expect(press.frame()).toContain('Remove memory?');
    await press(enter);
    expect(press.frame()).toContain('Remove server…');
    await press(enter);
    await press(down);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('No servers configured'));
    expect(JSON.parse(await readFile(file, 'utf8')).servers).toEqual({});
  } finally {
    await dispose();
  }
});

it('keeps invalid imports editable and backs out without saving', async () => {
  const { registry, manager, dispose } = await setup();
  try {
    const press = mount(<McpManager registry={registry} onClose={vi.fn()} />);
    await press(enter);
    await press(end);
    await press(enter);
    await press('{}');
    await press(enter);
    expect(press.frame()).toContain('Could not find any servers');
    await press(esc);
    expect(press.frame()).toContain('Add MCP server');
    expect(manager.getConfiguredServers()).toEqual([]);
  } finally {
    await dispose();
  }
});

it('cancels a connection that is waiting on the user', async () => {
  const { registry, manager, dispose } = await setup();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  try {
    await manager.addServerConfig('slow', { transport: 'http', url: 'https://slow.test/mcp' });
    const press = mount(<McpManager registry={registry} onClose={vi.fn()} />);
    await press(enter);
    await press(enter);
    expect(press.frame()).toContain('connecting');
    expect(press.frame()).toMatch(/esc.*cancel/i);
    await press(esc);
    await vi.waitFor(() => expect(press.frame()).toContain('was cancelled'));
    expect(manager.getServerStatus('slow').status).toBe('disconnected');
  } finally {
    vi.unstubAllGlobals();
    await manager.cleanup();
    await dispose();
  }
});

it('isolates plugin servers, rejects duplicates and preserves unreadable profiles', async () => {
  const { registry, manager, file, dispose } = await setup();
  try {
    manager.addPluginServers('example', { demo: { transport: 'http', url: 'https://example.test' } });
    const menu = mcpMenu(registry);
    const plugin = menu.rows[0]!.open!();
    expect(plugin.rows.map(row => row.id)).toEqual(['start']);
    const add = menu.rows.at(-1)!.open!();
    const next = add.rows.find(row => row.id === 'import')!.open!().input!.next;
    expect(() => next('{"servers":{"demo":{"url":"https://demo.test"}}}')).toThrow('already exists');
    const review = next('{"servers":{"one":{"url":"https://one.test"},"two":{"url":"https://two.test"}}}');
    const save = review.rows.at(-1)!.run!;
    await writeFile(file, 'invalid profile');
    await expect(save()).rejects.toThrow();
    expect(manager.getConfiguredServers()).toEqual(['demo']);
    await writeFile(file, '{"servers":{}}');
    await save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')).servers)).toEqual(['one', 'two']);
  } finally {
    await dispose();
  }
});
