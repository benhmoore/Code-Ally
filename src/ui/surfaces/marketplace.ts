import { marketplaceCommand } from '@agent/commands/MarketplaceCommand.js';
import type { ParsedArgs } from '@agent/commands/spec.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { MarketplaceInfo } from '../../marketplace/types.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { displayPath } from '@utils/pathUtils.js';
import { plural, joined } from '@utils/format.js';
import { question, runCommand, type SurfaceContext } from './context.js';

const installedPlugins = (registry: ServiceRegistry) => registry.get('plugin_manager')?.getInstalledPlugins() ?? [];
type InstalledPlugin = ReturnType<typeof installedPlugins>[number];
const act = (registry: ServiceRegistry, action: string, args?: ParsedArgs, to?: 'back' | 'root') => runCommand(registry, marketplaceCommand, action, args, to);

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
      'Add a marketplace', { placeholder: 'Folder, or github:owner/repository' },
      { label: 'continue', run: async source => ({ to: 'page', page: confirm({
        question: 'Add this marketplace?',
        effect: `Plugins from ${source} become available to install.`,
        verb: 'Add',
        run: () => act(registry, 'add', { source }, 'root'),
      }) }) },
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
        meta: joined(plugin.enabled ? 'enabled' : 'disabled', `v${plugin.version}`, plugin.marketplace),
        open: { verb: 'open', page: pluginPage(registry, plugin.pluginKey) },
      })),
      { id: 'status', label: 'Status of all plugins', run: { label: 'show', run: () => act(registry, 'status') } },
    ] : [],
  };
});

const pluginPage = (registry: ServiceRegistry, key: string): PageSource => page('plugin', () => {
  const plugin: InstalledPlugin | undefined = installedPlugins(registry).find(({ pluginKey }) => pluginKey === key);
  if (!plugin) throw new Error(`"${key}" is no longer installed`);
  return {
    kind: 'list',
    title: plugin.pluginName,
    meta: joined(`v${plugin.version}`, plugin.enabled ? 'enabled' : 'disabled'),
    facts: [{ label: 'Marketplace', value: plugin.marketplace }],
    rows: [
      { id: 'toggle', label: plugin.enabled ? 'Disable' : 'Enable', run: { label: plugin.enabled ? 'disable' : 'enable', run: () => act(registry, plugin.enabled ? 'disable' : 'enable', { plugin: key }) } },
      { id: 'update', label: 'Update…', run: { label: 'review', run: () => act(registry, 'update', { plugin: key }, 'back') } },
      { id: 'remove', label: 'Remove…', danger: true, run: { label: 'review', run: () => act(registry, 'remove', { name: key }, 'root') } },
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
        return {
          id: `plugin:${plugin.name}`, label: plugin.name, detail: plugin.description,
          meta: joined(`v${plugin.version}`, existing && 'installed'),
          ...(existing
            ? { open: { verb: 'open', page: pluginPage(registry, existing.pluginKey) } }
            : { run: { label: 'install', run: () => act(registry, 'install', { plugin: `${name}/${plugin.name}` }, 'back') } }),
        };
      }),
      { id: 'sync', label: 'Refresh', run: { label: 'refresh', run: () => act(registry, 'sync', { marketplace: name }) } },
      { id: 'remove', label: 'Remove this marketplace…', danger: true, run: { label: 'review', run: () => act(registry, 'remove', { name }, 'root') } },
    ],
  };
});
