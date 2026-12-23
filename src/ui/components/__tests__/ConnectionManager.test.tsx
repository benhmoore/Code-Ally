import React from 'react';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { ConfigManager } from '@services/ConfigManager.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { route } from '@config/modelConnections.js';
import { ConnectionManager } from '../ConnectionManager.js';
import { mount } from './mountMenu.js';

const enter = '\r',
  down = '\x1b[B',
  end = '\x1b[F',
  esc = '\x1b';

it('adds an authenticated endpoint, masks the key, browses and pins a background model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-menu-'));
  const manager = new ConfigManager(join(dir, 'config.json'));
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', manager);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('localhost') ? Response.json({ models: [] }) : Response.json({ data: [{ id: 'remote-model' }] })
    )
  );
  try {
    const press = mount(<ConnectionManager registry={registry} add onClose={vi.fn()} />);
    await press('remote');
    await press(enter);
    await press(down);
    await press(enter);
    await press('https://remote.test');
    await press(enter);
    await press(down);
    await press(enter);
    await press('hidden-key');
    expect(press.frame()).not.toContain('hidden-key');
    await press(enter);
    expect(press.frame()).toContain('Review remote');
    await press(end);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Saved remote'));
    await press(enter);
    await press(down);
    await press(enter);
    expect(press.frame()).toContain('remote-model');
    await press(enter);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Reasoning effort'));
    await press(enter);
    await vi.waitFor(() => expect(route(manager.getConfig(), 'service').model).toBe('remote-model'));
    expect(route(manager.getConfig(), 'service').preferred.api_key).toBe('hidden-key');
    expect(manager.getConfig().endpoint).toContain('localhost');
    await press(esc);
  } finally {
    vi.unstubAllGlobals();
    await registry.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

it('requires explicit approval before saving a shared model fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-menu-'));
  const manager = new ConfigManager(join(dir, 'config.json'));
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', manager);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ data: [{ id: 'shared', capabilities: ['tools'] }] }))
  );
  try {
    await manager.setValues({
      provider: 'openai-compat',
      model: 'shared',
      model_connections: {
        primary: 'local',
        others: [{ name: 'second', endpoint: 'https://second.test', provider: 'openai-compat', api_key: null }],
        allyFallbacks: [],
        serviceFallbacks: [],
      },
    });
    const press = mount(<ConnectionManager registry={registry} slot="ally" onClose={vi.fn()} />);
    await vi.waitFor(() => expect(press.frame()).toContain('shared · local, second'));
    await press(down);
    await press(enter);
    await press(down);
    await press(enter);
    await press(enter);
    await press(enter);
    expect(press.frame()).toContain('Approve and save fallback order');
    expect(route(manager.getConfig(), 'ally').fallbacks).toHaveLength(0);
    await press(end);
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Reasoning effort'));
    await press(enter);
    await vi.waitFor(() => expect(route(manager.getConfig(), 'ally').fallbacks[0]?.name).toBe('second'));
  } finally {
    vi.unstubAllGlobals();
    await registry.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

it('shows the image destination before pinning and can switch back to native images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-vision-menu-'));
  const manager = new ConfigManager(join(dir, 'config.json'));
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', manager);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ models: [
    { name: 'text-only', capabilities: ['tools'] },
    { name: 'observer', capabilities: ['vision'] },
  ] })));
  try {
    const press = mount(<ConnectionManager registry={registry} slot="vision" onClose={vi.fn()} />);
    await vi.waitFor(() => expect(press.frame()).toContain('observer'));
    expect(press.frame()).not.toContain('text-only');
    await press(enter);
    expect(press.frame()).toContain('2,000 characters');
    expect(press.frame()).toContain(manager.getConfig().endpoint);
    await press(enter);
    await vi.waitFor(() => expect(manager.getConfig().model_connections?.vision?.model).toBe('observer'));
    await vi.waitFor(() => expect(press.frame()).toContain('Use primary model for images'));
    await press(end);
    await press('\x1b[A');
    await press(enter);
    await vi.waitFor(() => expect(manager.getConfig().model_connections?.vision).toBeUndefined());
  } finally {
    vi.unstubAllGlobals();
    await registry.shutdown();
    await rm(dir, { recursive:true, force:true });
  }
});

it('asks for reasoning effort only when the model offers levels, with model default first and the current level marked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-effort-menu-'));
  const manager = new ConfigManager(join(dir, 'config.json'));
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', manager);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ data: [{ id: 'thinker' }, { id: 'plain', capabilities: ['tools'] }] }))
  );
  try {
    await manager.setValues({
      provider: 'openai-compat',
      model: 'thinker',
      reasoning_effort: 'medium',
      model_efforts: { default: { thinker: 'high' } },
    });
    const press = mount(<ConnectionManager registry={registry} slot="ally" onClose={vi.fn()} />);
    await vi.waitFor(() => expect(press.frame()).toContain('thinker · default'));
    await vi.waitFor(() => expect(press.frame()).toContain('Reasoning effort · high'));
    await press(end);
    await press('\x1b[A');
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Model default'));
    const frame = press.frame();
    expect(frame.indexOf('Model default')).toBeLessThan(frame.indexOf('low'));
    expect(frame).toMatch(/high · current/);
    expect(frame).not.toMatch(/medium · current/);
    await press(down);
    await press(down);
    await press(enter);
    await vi.waitFor(() => expect(manager.getConfig().model_efforts?.default?.thinker).toBe('medium'));
    expect(manager.getConfig().reasoning_effort).toBe('medium');
  } finally {
    vi.unstubAllGlobals();
    await registry.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

it('skips the effort step for a model without effort levels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-effort-menu-'));
  const manager = new ConfigManager(join(dir, 'config.json'));
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', manager);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ models: [{ name: 'plain-model', capabilities: ['tools'] }] })));
  try {
    const press = mount(<ConnectionManager registry={registry} slot="service" onClose={vi.fn()} />);
    await vi.waitFor(() => expect(press.frame()).toContain('plain-model'));
    await press(enter);
    await press(enter);
    await vi.waitFor(() => expect(manager.getConfig().service_model).toBe('plain-model'));
    expect(manager.getConfig().model_efforts ?? null).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    await registry.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
