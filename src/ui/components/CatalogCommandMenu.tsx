import React, { useCallback, useEffect, useState } from 'react';
import { InstructionsCommand } from '@agent/commands/InstructionsCommand.js';
import { DebugCommand } from '@agent/commands/DebugCommand.js';
import { MarketplaceCommand } from '@agent/commands/MarketplaceCommand.js';
import { ProjectCommand } from '@agent/commands/ProjectCommand.js';
import { SkillCommand } from '@agent/commands/SkillCommand.js';
import { getActiveProfile, getProfileInstructionsFile, getProjectInstructionsFile } from '@config/paths.js';
import type { MarketplaceInfo } from '../../marketplace/types.js';
import { logger, LogLevel } from '@services/Logger.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { SkillInfo } from '@services/SkillManager.js';
import { formatError } from '@utils/errorUtils.js';
import { ManagementMenu, type MenuPage } from './ManagementMenu.js';
import { plural } from '../theme/format.js';

const commands = {
  skill: SkillCommand,
  instructions: InstructionsCommand,
  project: ProjectCommand,
  debug: DebugCommand,
  marketplace: MarketplaceCommand,
};

type Props = {
  menu: keyof typeof commands;
  registry: ServiceRegistry;
  onClose: () => void;
  execute: (args: string[]) => void;
};
type Action = (...args: string[]) => Promise<string>;

function review(label: string, description: string, run: () => Promise<string>, danger = false): MenuPage {
  return {
    title: label + '?', body: description,
    rows: [
      { id: 'cancel', label: 'Cancel', back: true },
      { id: 'confirm', label, run, danger, after: { root: true } },
    ],
  };
}

function projectPage(action: Action, execute: Props['execute']): MenuPage {
  const file = getProjectInstructionsFile();
  return {
    title: 'Project instructions', description: file,
    rows: [
      { id: 'view', label: 'View ALLY.md', report: () => action('view') },
      { id: 'edit', label: 'Open ALLY.md in the default app', run: () => action('edit') },
      { id: 'init', label: 'Set up project instructions', run: async () => { execute(['init']); return ''; } },
      { id: 'clear', label: 'Delete ALLY.md', danger: true,
        open: () => review('Delete ALLY.md', file, () => action('clear'), true) },
    ],
  };
}

function debugPage(action: Action): MenuPage {
  const enabled = logger.getLevel() === LogLevel.DEBUG;
  return {
    title: 'Diagnostics', meta: 'Logging · ' + LogLevel[logger.getLevel()],
    rows: [
      { id: 'calls', label: 'Recent tool calls', report: () => action('calls') },
      { id: 'errors', label: 'Failed tool calls', report: () => action('errors') },
      { id: 'logging', label: enabled ? 'Disable debug logging' : 'Enable debug logging',
        run: () => action(enabled ? 'disable' : 'enable') },
      ...['dump', 'request', 'agent'].map(id => {
        const label = DebugCommand.metadata.subcommands!.find(entry => entry.name === id)!.description;
        return { id, label, open: () => review(label,
          'The local file may include private prompts, code, and tool output.', () => action(id)) };
      }),
    ],
  };
}

function skillsPage(skills: SkillInfo[], action: Action): MenuPage {
  return {
    title: 'Skills', meta: String(skills.length),
    description: skills.length ? 'Select a skill to read its instructions.' : 'No skills found.',
    rows: [
      ...skills.map(skill => ({
        id: 'skill-' + skill.name, label: skill.name + ' · ' + skill.source,
        detail: skill.description, report: () => action('show', skill.name),
      })),
      { id: 'reload', label: 'Reload skills from disk', run: () => action('reload') },
    ],
  };
}

function marketplacePage(sources: MarketplaceInfo[], registry: ServiceRegistry, action: Action): MenuPage {
  const installed = registry.get('plugin_manager')?.getInstalledPlugins() ?? [];
  const pluginPage = (plugin: typeof installed[number]): MenuPage => {
    const key = plugin.pluginKey;
    const toggle = plugin.enabled ? 'disable' : 'enable';
    return {
      title: key, meta: 'v' + plugin.version,
      rows: [
        { id: toggle, label: plugin.enabled ? 'Disable' : 'Enable', detail: 'Takes effect after restart.',
          run: () => action(toggle, key), after: { root: true } },
        { id: 'update', label: 'Update', open: () => review('Update plugin', key, () => action('update', key)) },
        { id: 'remove', label: 'Uninstall', danger: true,
          open: () => review('Uninstall plugin', key, () => action('uninstall', key), true) },
      ],
    };
  };
  const sourcePage = (source: MarketplaceInfo): MenuPage => ({
    title: source.name, description: source.description,
    rows: [
      ...source.plugins.map(plugin => {
        const existing = installed.find(p => p.pluginName === plugin.name && p.marketplace === source.name);
        const path = source.name + '/' + plugin.name;
        return {
          id: 'plugin-' + plugin.name,
          label: plugin.name + ' · v' + plugin.version + (existing ? ' · Installed' : ''),
          detail: plugin.description,
          open: () => existing ? pluginPage(existing) : review('Install ' + path,
            'Installation can start plugin servers. Only install from trusted sources.', () => action('install', path)),
        };
      }),
      { id: 'sync', label: 'Refresh marketplace', run: () => action('sync', source.name), after: { root: true } },
      { id: 'remove', label: 'Remove marketplace', danger: true,
        open: () => review('Remove marketplace', source.name, () => action('remove', source.name), true) },
    ],
  });
  return {
    title: 'Plugin marketplace',
    rows: [
      { id: 'installed', label: 'Installed plugins · ' + installed.length, open: () => ({
        title: 'Installed plugins',
        rows: [
          ...installed.map(plugin => ({
            id: plugin.pluginKey, label: plugin.pluginName + (plugin.enabled ? ' · Enabled' : ' · Disabled'),
            detail: plugin.marketplace + ' · v' + plugin.version, open: () => pluginPage(plugin),
          })),
          { id: 'status', label: 'View plugin status', report: () => action('status') },
        ],
      }) },
      ...sources.map(source => ({
        id: 'source-' + source.name, label: source.name + ' · ' + plural(source.plugins.length, 'plugin'),
        detail: source.source.type === 'directory' ? source.source.path : 'github:' + source.source.repo,
        open: () => sourcePage(source),
      })),
      { id: 'add', label: 'Add marketplace', open: () => ({
        title: 'Add marketplace', rows: [], input: {
          placeholder: 'Directory or github:owner/repository',
          next: value => review('Add marketplace', value, () => action('add', value)),
        },
      }) },
    ],
  };
}

export function CatalogCommandMenu({ menu, registry, execute, onClose }: Props) {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [sources, setSources] = useState<MarketplaceInfo[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(menu === 'skill' || menu === 'marketplace');

  const refresh = useCallback(async (current: () => boolean = () => true) => {
    try {
      if (menu === 'skill') {
        const manager = registry.getSkillManager();
        if (!manager) throw new Error('Skill system unavailable.');
        const data = await manager.listSkills();
        if (current()) setSkills(data);
      } else if (menu === 'marketplace') {
        const manager = registry.get('marketplace_manager');
        if (!manager) throw new Error('Marketplace unavailable.');
        const data = await manager.listMarketplaces();
        if (current()) setSources(data);
      }
      if (current()) setError(undefined);
    } catch (reason) {
      if (current()) setError(formatError(reason));
    } finally {
      if (current()) setLoading(false);
    }
  }, [menu, registry]);
  useEffect(() => {
    let current = true;
    void refresh(() => current);
    return () => { current = false; };
  }, [refresh]);

  const action: Action = async (...args) => {
    const result = await new commands[menu]().execute(args, [], registry);
    if (result.metadata?.isError) throw new Error(result.response ?? 'Command failed');
    if (menu === 'marketplace' || args[0] === 'reload') await refresh();
    return result.confirmation ?? result.response ?? '';
  };

  const root = (): MenuPage => {
    const title = commands[menu].metadata.description;
    if (loading) return { title, description: 'Loading…', rows: [] };
    if (error) return { title, description: error, rows: [
      { id: 'retry', label: 'Retry', run: async () => { await refresh(); return ''; } },
    ] };
    switch (menu) {
      case 'instructions': return {
        title: 'Profile instructions', meta: getActiveProfile(), description: getProfileInstructionsFile(),
        rows: [
          { id: 'view', label: 'View instructions', report: () => action('view') },
          { id: 'edit', label: 'Edit instructions in the default app',
            detail: 'Creates instructions.md if needed. Applies to all projects in this profile.',
            run: () => action('edit') },
        ],
      };
      case 'project': return projectPage(action, execute);
      case 'debug': return debugPage(action);
      case 'skill': return skillsPage(skills, action);
      case 'marketplace': return marketplacePage(sources, registry, action);
    }
  };
  return <ManagementMenu root={root} onClose={onClose}/>;
}
