import React from 'react';
import { expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as paths from '@config/paths.js';
import { InstructionsCommand } from '@agent/commands/InstructionsCommand.js';
import { OpenCommand } from '@agent/commands/OpenCommand.js';
import { DebugCommand } from '@agent/commands/DebugCommand.js';
import { MarketplaceCommand } from '@agent/commands/MarketplaceCommand.js';
import { ProjectCommand } from '@agent/commands/ProjectCommand.js';
import { SkillCommand } from '@agent/commands/SkillCommand.js';
import type { CommandExecutionContext } from '@agent/commands/types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType } from '@shared/index.js';
import { CatalogCommandMenu } from '../CatalogCommandMenu.js';
import { mount } from './mountMenu.js';

const enter = '\r', down = '\x1b[B', end = '\x1b[F', escape = '\x1b';

it.each([InstructionsCommand, SkillCommand, ProjectCommand, MarketplaceCommand, DebugCommand])(
  'opens $metadata.name without appending a help block and keeps noninteractive help',
  async Constructor => {
    const emit = vi.fn();
    const registry = { get: () => ({ emit }) } as unknown as ServiceRegistry;
    const command = new Constructor();
    expect((await command.execute([], [], registry)).response).toBeTruthy();
    expect(emit).not.toHaveBeenCalled();
    expect(await command.execute([], [], registry, { interactive: true } as CommandExecutionContext))
      .toEqual({ handled: true });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: ActivityEventType.COMMAND_MENU_REQUEST,
      data: expect.objectContaining({ menu: command.name.slice(1) }),
    }));
  }
);

it('reads a skill in place and refreshes the list after reload', async () => {
  const skill = { name: 'example', source: 'project', description: 'Test skill', instructions: 'Use this skill' };
  const manager = {
    listSkills: vi.fn().mockResolvedValueOnce([skill]).mockResolvedValue([]),
    getSkill: vi.fn().mockResolvedValue(skill),
    reload: vi.fn(), getSkillCount: () => 0,
  };
  const registry = { getSkillManager: () => manager } as unknown as ServiceRegistry;
  const press = mount(<CatalogCommandMenu menu="skill" registry={registry} onClose={vi.fn()} execute={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('example'));
  await press(enter);
  await vi.waitFor(() => expect(press.frame()).toContain('Use this skill'));
  await press(escape);
  await press(end);
  await press(enter);
  await vi.waitFor(() => expect(press.frame()).toContain('No skills found'));
  expect(manager.reload).toHaveBeenCalledOnce();
});

it('reviews uninstall with Cancel selected and targets the chosen marketplace', async () => {
  const plugin = { pluginKey: 'example@demo', pluginName: 'example', marketplace: 'demo', version: '1', enabled: true };
  const uninstall = vi.fn().mockResolvedValue({ success: true, pluginName: 'example' });
  const services = {
    plugin_manager: { getInstalledPlugins: () => [plugin], uninstall },
    marketplace_manager: { listMarketplaces: async () => [] },
    skill_manager: { removePluginSkills: vi.fn() },
  };
  const registry = { get: (key: keyof typeof services) => services[key] } as unknown as ServiceRegistry;
  const press = mount(<CatalogCommandMenu menu="marketplace" registry={registry} onClose={vi.fn()} execute={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Installed plugins'));
  await press(enter);
  await press(enter);
  await press(end);
  await press(enter);
  expect(press.frame()).toContain('example@demo');
  await press(enter);
  expect(uninstall).not.toHaveBeenCalled();
  await press(enter);
  await press(down);
  await press(enter);
  expect(uninstall).toHaveBeenCalledWith('example@demo');
  expect(services.skill_manager.removePluginSkills).toHaveBeenCalledWith('example');
});

it('returns to the project manager on cancel and launches the wizard explicitly', async () => {
  const execute = vi.fn();
  const press = mount(<CatalogCommandMenu menu="project" registry={{} as ServiceRegistry} onClose={vi.fn()} execute={execute}/>);
  await press(end);
  await press(enter);
  expect(press.frame()).toContain('Cancel');
  await press(escape);
  await press('\x1b[A');
  await press(enter);
  expect(execute).toHaveBeenCalledWith(['init']);
});

it('reviews local debug exports before writing anything', async () => {
  const press = mount(<CatalogCommandMenu menu="debug" registry={{} as ServiceRegistry} onClose={vi.fn()} execute={vi.fn()}/>);
  await press(end);
  await press(enter);
  expect(press.frame()).toContain('private prompts');
  expect(press.frame()).toContain('Cancel');
  await press(escape);
  expect(press.frame()).toContain('Diagnostics');
});

it('views and edits profile instructions without truncating the file or launching a real app', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ally-instructions-'));
  const file = join(dir, 'instructions.md');
  const path = vi.spyOn(paths, 'getProfileInstructionsFile').mockReturnValue(file);
  const open = vi.spyOn(OpenCommand.prototype, 'execute').mockResolvedValue({ handled: true, confirmation: 'Opened' });
  const registry = {} as ServiceRegistry;
  try {
    const press = mount(<CatalogCommandMenu menu="instructions" registry={registry} onClose={vi.fn()} execute={vi.fn()}/>);
    await press(down);
    await press(enter);
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith([file], [], registry));
    expect(await readFile(file, 'utf8')).toBe('');
    await writeFile(file, 'Use American English.');
    await press(enter);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    await press('\x1b[A');
    await press(enter);
    await vi.waitFor(() => expect(press.frame()).toContain('Use American English.'));
  } finally {
    path.mockRestore();
    open.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
