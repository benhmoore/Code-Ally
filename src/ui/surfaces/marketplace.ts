import { MarketplaceCommand } from '@agent/commands/MarketplaceCommand.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { MarketplaceInfo } from '../../marketplace/types.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { displayPath, plural } from '../theme/format.js';
import { question, runCommand, type SurfaceContext } from './context.js';

const installedPlugins = (registry: ServiceRegistry) => registry.get('plugin_manager')?.getInstalledPlugins() ?? [];
type InstalledPlugin = ReturnType<typeof installedPlugins>[number];
const act = (registry: ServiceRegistry, args: string[], to?: 'stay' | 'back' | 'root') => runCommand(new MarketplaceCommand(), registry, args, to);

async function marketplaces(registry: ServiceRegistry): Promise<MarketplaceInfo[]> {
  const manager = registry.get('marketplace_manager');
  if (!manager) throw new Error('The plugin marketplace is unavailable');
  return manager.listMarketplaces();
}

export const marketplacePage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('marketplaces', async () => ({
  kind: 'list',
  title: 'Plugin marketplace',
  rows: [
    { id: 'installed', label: 'Installed plugins', meta: String(installedPlugins(registry).length), open: { verb: 'open', page: installedPage(registry) } },
    ...(await marketplaces(registry)).map((source): Row => ({
      id: `source:${source.name}`, label: source.name, meta: plural(source.plugins.length, 'plugin'),
      detail: source.source.type === 'directory' ? displayPath(source.source.path ?? '') : `github:${source.source.repo}`,
      open: { verb: 'open', page: sourcePage(registry, source.name) },
    })),
    { id: 'add', label: 'Add a marketplace…', open: { verb: 'add', page: question(
      'Add a marketplace', { placeholder: 'Folder, or github:owner/repository' }, 'continue', source => ({ to: 'page', page: confirm({
        question: 'Add this marketplace?',
        effect: `Plugins from ${source} become available to install.`,
        verb: 'Add',
        run: () => act(registry, ['add', source], 'root'),
      }) }),
    ) } },
  ],
}));

const installedPage = (registry: ServiceRegistry): PageSource => page('installed plugins', () => {
  const plugins = installedPlugins(registry);
  return {
    kind: 'list',
    title: 'Installed plugins',
    empty: 'No plugins installed.',
    rows: plugins.length ? [
      ...plugins.map((plugin): Row => ({
        id: plugin.pluginKey, label: plugin.pluginName,
        meta: `${plugin.enabled ? 'enabled' : 'disabled'} · v${plugin.version} · ${plugin.marketplace}`,
        open: { verb: 'open', page: pluginPage(registry, plugin.pluginKey) },
      })),
      { id: 'status', label: 'Status of all plugins', run: { label: 'show', run: () => act(registry, ['status']) } },
    ] : [],
  };
});

const pluginPage = (registry: ServiceRegistry, key: string): PageSource => page('plugin', () => {
  const plugin: InstalledPlugin | undefined = installedPlugins(registry).find(({ pluginKey }) => pluginKey === key);
  if (!plugin) throw new Error(`"${key}" is no longer installed`);
  return {
    kind: 'list',
    title: plugin.pluginName,
    meta: `v${plugin.version} · ${plugin.enabled ? 'enabled' : 'disabled'}`,
    facts: [{ label: 'Marketplace', value: plugin.marketplace }],
    rows: [
      { id: 'toggle', label: plugin.enabled ? 'Disable' : 'Enable', detail: 'Takes effect after a restart',
        run: { label: plugin.enabled ? 'disable' : 'enable', run: () => act(registry, [plugin.enabled ? 'disable' : 'enable', key]) } },
      { id: 'update', label: 'Update…', open: { verb: 'review', page: confirm({
        question: `Update "${key}"?`, effect: 'The newest version replaces the installed one and can run its own code.', verb: 'Update',
        run: () => act(registry, ['update', key], 'back'),
      }) } },
      { id: 'remove', label: 'Uninstall…', danger: true, open: { verb: 'review', page: confirm({
        question: `Uninstall "${key}"?`, effect: 'Its commands, skills and servers are removed.', verb: 'Uninstall',
        run: () => act(registry, ['uninstall', key], 'root'),
      }) } },
    ],
  };
});

const sourcePage = (registry: ServiceRegistry, name: string): PageSource => page('marketplace', async () => {
  const source = (await marketplaces(registry)).find(item => item.name === name);
  if (!source) throw new Error(`"${name}" is no longer registered`);
  const installed = installedPlugins(registry).filter(({ marketplace }) => marketplace === name);
  return {
    kind: 'list',
    title: name,
    text: source.description,
    rows: [
      ...source.plugins.map((plugin): Row => {
        const existing = installed.find(({ pluginName }) => pluginName === plugin.name);
        const path = `${name}/${plugin.name}`;
        return {
          id: `plugin:${plugin.name}`, label: plugin.name, detail: plugin.description,
          meta: `v${plugin.version}${existing ? ' · installed' : ''}`,
          open: existing ? { verb: 'open', page: pluginPage(registry, existing.pluginKey) } : { verb: 'install', page: confirm({
            question: `Install "${path}"?`,
            effect: 'A plugin can run its own servers on this computer, so install only what you trust.',
            verb: 'Install',
            run: () => act(registry, ['install', path], 'back'),
          }) },
        };
      }),
      { id: 'sync', label: 'Refresh', run: { label: 'refresh', run: () => act(registry, ['sync', name]) } },
      { id: 'remove', label: 'Remove this marketplace…', danger: true, open: { verb: 'review', page: confirm({
        question: `Remove "${name}"?`,
        effect: 'Its plugins can no longer be installed or updated.',
        verb: 'Remove',
        run: () => act(registry, ['remove', name], 'root'),
      }) } },
    ],
  };
});
