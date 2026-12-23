import { plural } from '@utils/format.js';
import { formatError } from '@utils/errorUtils.js';
import { resolvePath, displayPath } from '@utils/pathUtils.js';
import type { InstalledPlugin, PluginLifecycle, PluginUpdate } from '../../marketplace/PluginLifecycle.js';
import type { MarketplaceSource } from '../../marketplace/types.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { unquote } from './parseArgs.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const marketplacesOf = (context: CommandContext) => service(context, 'marketplace_manager', 'The plugin marketplace');
const lifecycleOf = (context: CommandContext) => service(context, 'plugin_lifecycle', 'The list of plugins');
const installedOf = (context: CommandContext) => service(context, 'plugin_manager', 'The list of plugins').getInstalledPlugins();

const PLUGIN = { name: 'plugin', complete: 'plugin' } as const;
const TRUST = 'A plugin can run its own programs on this computer, so install only what you trust.';

/** Where a marketplace is, as it is typed. */
export const marketplaceSourceOf = (typed: string): MarketplaceSource =>
  typed.startsWith('github:') ? { type: 'github', repo: typed.slice('github:'.length) } : { type: 'directory', path: resolvePath(unquote(typed)) };
const describeSource = ({ type, path, repo }: MarketplaceSource) => type === 'directory' ? displayPath(path ?? '') : `github:${repo}`;

function withPlugin(context: CommandContext, name: string, then: (plugin: InstalledPlugin, plugins: PluginLifecycle) => CommandResult | Promise<CommandResult>) {
  const plugins = lifecycleOf(context);
  const plugin = plugins.find(name);
  return plugin ? then(plugin, plugins) : failure(`No plugin "${name}" is installed. Use /marketplace to see them.`);
}

/** What the plugin added, which is only worth reading when there is something to say about it. */
function describe(done: string, { commands = [], skills = 0, servers = [], problems = [] }: Partial<PluginUpdate>): string {
  const parts = [
    ...commands.map(name => `/${name}`),
    skills ? plural(skills, 'skill') : '',
    servers.length ? plural(servers.length, 'server') : '',
  ].filter(Boolean).join(', ');
  return [`${done}${parts ? `. It adds ${parts}.` : ''}`, ...problems.map(problem => `- ${problem}`)].join('\n');
}

async function install(typed: string, context: CommandContext): Promise<CommandResult> {
  const available = await marketplacesOf(context).listAvailablePlugins();
  const matches = available.filter(({ marketplace, name }) => name === typed || `${marketplace}/${name}` === typed);
  const [found, other] = matches;
  if (!found) return failure(`No marketplace has a plugin "${typed}". Use /marketplace to see what there is.`);
  if (other) return failure(`"${typed}" is in ${matches.map(({ marketplace }) => marketplace).join(' and ')}. Use /marketplace install <marketplace>/${typed}.`);
  return ask({
    question: `Install "${found.name}" from ${found.marketplace}?`,
    effect: TRUST,
    verb: 'Install',
    ...(found.description && { details: { text: found.description } }),
  }, async () => {
    const installed = await lifecycleOf(context).install(found.marketplace, found.name);
    return report(describe(`Installed ${found.name} ${installed.plugin.version}`, installed));
  });
}

async function remove(name: string, context: CommandContext): Promise<CommandResult> {
  const marketplaces = marketplacesOf(context);
  if ((await marketplaces.listMarketplaces()).some(marketplace => marketplace.name === name)) {
    return ask({
      question: `Remove marketplace "${name}"?`,
      effect: 'Its plugins can no longer be installed or updated. Installed ones stay.',
      verb: 'Remove',
    }, async () => {
      await marketplaces.removeMarketplace(name);
      return notice(`Removed marketplace ${name}`);
    });
  }
  const plugin = lifecycleOf(context).find(name);
  if (!plugin) return failure(`No plugin or marketplace "${name}". Use /marketplace to see them.`);
  return ask({
    question: `Remove plugin "${plugin.pluginName}"?`, effect: 'Its commands, skills, servers and hooks go with it.', verb: 'Remove',
  }, async () => {
    await lifecycleOf(context).remove(plugin);
    return notice(`Removed ${plugin.pluginName}`);
  });
}

async function update(name: string | undefined, context: CommandContext): Promise<CommandResult> {
  const lifecycle = lifecycleOf(context);
  const chosen = name ? [lifecycle.find(name)].filter(plugin => plugin !== undefined) : installedOf(context);
  if (!chosen.length) return name ? failure(`No plugin "${name}" is installed. Use /marketplace to see them.`) : notice('No plugins are installed');
  return ask({
    question: chosen.length === 1 ? `Update "${chosen[0]!.pluginName}"?` : `Update ${plural(chosen.length, 'plugin')}?`,
    effect: 'The newest version takes the place of the installed one and can run its own programs.',
    verb: 'Update',
  }, async () => {
    const outcomes: string[] = [];
    for (const plugin of chosen) {
      try {
        const updated = await lifecycle.update(plugin);
        const what = `${plugin.pluginName} ${updated.plugin.version}`;
        outcomes.push(updated.changed ? describe(`Updated to ${what}`, updated) : `${what} is the newest version`);
      } catch (error) {
        if (chosen.length === 1) throw error;
        outcomes.push(`${plugin.pluginName} was not updated: ${formatError(error)}`);
      }
    }
    return report(outcomes.join('\n\n'));
  });
}

export const marketplaceCommand: CommandSpec = {
  name: 'marketplace',
  description: 'Find, install and manage plugins',
  category: 'Marketplace',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'marketplace' }) }),
    action({
      name: 'list',
      description: 'List the marketplaces and their plugins',
      async run(_, context) {
        const marketplaces = await marketplacesOf(context).listMarketplaces();
        if (!marketplaces.length) return report('No marketplaces yet. Use `/marketplace add <source>` to add one.');
        return report(marketplaces.map(({ name, source, description, plugins }) => [
          `**${name}** (${describeSource(source)})`, description, '',
          ...(plugins.length ? plugins.map(plugin => `- ${plugin.name} ${plugin.version}: ${plugin.description}`) : ['It has no plugins.']),
        ].join('\n')).join('\n\n'));
      },
    }),
    action({
      name: 'status',
      description: 'Show the installed plugins and their servers',
      run(_, context) {
        const plugins = installedOf(context);
        if (!plugins.length) return report('No plugins are installed. Use `/marketplace` to find one.');
        const servers = context.registry.get('mcp_server_manager');
        return report(plugins.map(({ pluginName, version, enabled, marketplace, installedAt }) => [
          `**${pluginName}** ${version} (${enabled ? 'enabled' : 'disabled'})`,
          `From ${marketplace}, installed ${installedAt.split('T')[0]}`,
          ...(servers?.getConfiguredServers() ?? []).filter(name => servers?.getServerPluginOwner(name) === pluginName).map(name => {
            const { status, toolCount = 0 } = servers!.getServerStatus(name);
            return `- Server ${name}: ${status}, ${plural(toolCount, 'tool')}`;
          }),
        ].join('\n')).join('\n\n'));
      },
    }),
    action({
      name: 'add',
      description: 'Add a marketplace from a folder or github:owner/repository',
      args: [{ name: 'source', rest: true, complete: 'directory' }],
      run: async ({ source }, context) =>
        notice(`Added marketplace ${await marketplacesOf(context).addMarketplace(marketplaceSourceOf(source))}`),
    }),
    action({
      name: 'sync',
      description: 'Get the newest list of plugins',
      args: [{ name: 'marketplace', optional: true, complete: 'marketplace' }],
      async run({ marketplace }, context) {
        const marketplaces = marketplacesOf(context);
        if (marketplace) {
          await marketplaces.syncMarketplace(marketplace);
          return notice(`Refreshed ${marketplace}`);
        }
        const { synced, problems } = await marketplaces.syncAll();
        if (problems.length) return failure(['Not refreshed:', ...problems.map(problem => `- ${problem}`)].join('\n'));
        return notice(synced.length ? `Refreshed ${plural(synced.length, 'marketplace')}` : 'There are no marketplaces to refresh');
      },
    }),
    action({
      name: 'install',
      description: 'Install a plugin',
      args: [{ name: 'plugin', complete: 'marketplace-plugin' }],
      run: ({ plugin }, context) => install(plugin, context),
    }),
    action({
      name: 'update',
      description: 'Update one plugin or all of them',
      args: [{ ...PLUGIN, optional: true }],
      run: ({ plugin }, context) => update(plugin, context),
    }),
    action({
      name: 'enable',
      description: 'Enable a plugin',
      args: [PLUGIN],
      run: ({ plugin: name }, context) => withPlugin(context, name, async (plugin, plugins) => {
        if (plugin.enabled) return notice(`${plugin.pluginName} is enabled already`);
        const enabled = await plugins.enable(plugin);
        return enabled.problems.length ? report(describe(`Enabled ${plugin.pluginName}`, enabled)) : notice(`Enabled ${plugin.pluginName}`);
      }),
    }),
    action({
      name: 'disable',
      description: 'Disable a plugin without removing it',
      args: [PLUGIN],
      run: ({ plugin: name }, context) => withPlugin(context, name, async (plugin, plugins) => {
        if (!plugin.enabled) return notice(`${plugin.pluginName} is disabled already`);
        await plugins.disable(plugin);
        return notice(`Disabled ${plugin.pluginName}`);
      }),
    }),
    action({
      name: 'remove',
      description: 'Remove a plugin or a marketplace',
      args: [{ name: 'name', complete: 'plugin' }],
      run: ({ name }, context) => remove(name, context),
    }),
  ],
};
