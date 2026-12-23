/**
 * MarketplaceCommand - Manage plugin marketplaces and installed plugins
 *
 * Handles marketplace registration, plugin installation/removal, and plugin state.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { formatError } from '@utils/errorUtils.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import type { MCPServerConfig } from '@mcp/MCPConfig.js';
import { toKebabCase } from '@utils/namingValidation.js';
import type { PluginManager } from '../../marketplace/PluginManager.js';
import { plural } from '@ui/theme/format.js';

export class MarketplaceCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/marketplace',
    description: 'Manage plugin marketplaces',
    helpCategory: 'Marketplace',
    subcommands: [
      { name: 'list', description: 'List known marketplaces and their plugins' },
      { name: 'add', description: 'Register a marketplace source', args: '<path-or-repo>' },
      { name: 'remove', destructive: true, description: 'Unregister a marketplace', args: '<name>' },
      { name: 'sync', description: 'Refresh marketplaces from source', args: '[name]' },
      { name: 'install', destructive: true, description: 'Install a plugin', args: '<name> or <marketplace/name>' },
      { name: 'uninstall', destructive: true, description: 'Uninstall a plugin', args: '<name>' },
      { name: 'update', destructive: true, description: 'Update one or all plugins', args: '[name]' },
      { name: 'status', description: 'Show installed plugins with status' },
      { name: 'enable', description: 'Enable a plugin', args: '<name>' },
      { name: 'disable', description: 'Disable a plugin', args: '<name>' },
    ],
  };

  static {
    CommandRegistry.register(MarketplaceCommand.metadata);
  }

  readonly name = MarketplaceCommand.metadata.name;
  readonly description = MarketplaceCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'marketplace' });
    }

    const argString = args.join(' ').trim();
    const parts = argString.split(/\s+/);
    const subcommand = parts[0];

    if (!subcommand) {
      return this.showHelp();
    }

    switch (subcommand.toLowerCase()) {
      case 'list':
        return this.listMarketplaces(serviceRegistry);
      case 'add':
        return this.addMarketplace(parts.slice(1).join(' ').trim(), serviceRegistry);
      case 'remove':
        return this.removeMarketplace(parts.slice(1).join(' ').trim(), serviceRegistry, context);
      case 'sync':
        return this.syncMarketplace(parts.slice(1).join(' ').trim(), serviceRegistry);
      case 'install':
        return this.installPlugin(parts.slice(1).join(' ').trim(), serviceRegistry, context);
      case 'uninstall':
        return this.uninstallPlugin(parts.slice(1).join(' ').trim(), serviceRegistry, context);
      case 'update':
        return this.updatePlugin(parts.slice(1).join(' ').trim(), serviceRegistry, context);
      case 'status':
        return this.showStatus(serviceRegistry);
      case 'enable':
        return this.togglePlugin(parts.slice(1).join(' ').trim(), true, serviceRegistry);
      case 'disable':
        return this.togglePlugin(parts.slice(1).join(' ').trim(), false, serviceRegistry);
      default:
        return failure(`Unknown marketplace subcommand: ${subcommand}. Use /help marketplace.`);
    }
  }

  // ===========================================================================
  // Subcommands
  // ===========================================================================

  private showHelp(): CommandResult {
    const lines = [
      '**Plugin Marketplace**',
      '',
      '`/marketplace list`                List known marketplaces and plugins',
      '`/marketplace add <path>`          Register a local directory as a marketplace',
      '`/marketplace add github:<repo>`   Register a GitHub repo as a marketplace',
      '`/marketplace remove <name>`       Unregister a marketplace',
      '`/marketplace sync [name]`         Refresh marketplaces from source',
      '`/marketplace install <plugin>`    Install a plugin (or marketplace/plugin)',
      '`/marketplace uninstall <plugin>`  Uninstall a plugin',
      '`/marketplace update [plugin]`     Update a plugin (or all)',
      '`/marketplace status`              Show installed plugins with status',
      '`/marketplace enable <plugin>`     Enable a plugin',
      '`/marketplace disable <plugin>`    Disable a plugin',
    ];
    return report(lines.join('\n'));
  }

  private async listMarketplaces(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const mm = serviceRegistry.get('marketplace_manager');
    if (!mm) return failure('Marketplace manager not available');

    const marketplaces = await mm.listMarketplaces();

    if (marketplaces.length === 0) {
      return report(
        'No marketplaces registered. Use `/marketplace add <path>` to add one.'
      );
    }

    const lines: string[] = ['**Known Marketplaces**', ''];

    for (const mkt of marketplaces) {
      const sourceLabel =
        mkt.source.type === 'directory'
          ? mkt.source.path || 'unknown'
          : `github:${mkt.source.repo}`;
      lines.push(`**${mkt.name}** (${sourceLabel})`);
      lines.push(`  ${mkt.description} | Owner: ${mkt.owner}`);

      if (mkt.plugins.length > 0) {
        for (const p of mkt.plugins) {
          lines.push(`  - ${p.name} v${p.version} — ${p.description}`);
        }
      } else {
        lines.push('  (no plugins)');
      }
      lines.push('');
    }

    return report(lines.join('\n'));
  }

  private async addMarketplace(
    input: string,
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    if (!input) {
      return failure('Usage: /marketplace add <path> or /marketplace add github:<owner/repo>');
    }

    const mm = serviceRegistry.get('marketplace_manager');
    if (!mm) return failure('Marketplace manager not available');

    try {
      let source: { type: 'directory' | 'github'; path?: string; repo?: string };
      if (input.startsWith('github:')) {
        source = { type: 'github', repo: input.slice(7) };
      } else {
        source = { type: 'directory', path: input };
      }

      const name = await mm.addMarketplace(source);
      return notice(`Marketplace '${name}' added successfully.`);
    } catch (error) {
      return failure(formatError(error));
    }
  }

  private async removeMarketplace(
    name: string,
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!name) return failure('Usage: /marketplace remove <name>');

    const mm = serviceRegistry.get('marketplace_manager');
    if (!mm) return failure('Marketplace manager not available');

    if (!(await mm.listMarketplaces()).some(marketplace => marketplace.name === name)) return failure(`No marketplace named '${name}'`);
    return this.askFirst(context, {
      question: `Remove "${name}"?`,
      effect: 'Its plugins can no longer be installed or updated.',
      verb: 'Remove',
    }, async () => {
      try {
        await mm.removeMarketplace(name);
        return notice(`Removed marketplace ${name}`);
      } catch (error) {
        return failure(formatError(error));
      }
    });
  }

  private async syncMarketplace(
    name: string,
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const mm = serviceRegistry.get('marketplace_manager');
    if (!mm) return failure('Marketplace manager not available');

    try {
      if (name) {
        await mm.syncMarketplace(name);
        return notice(`Marketplace '${name}' synced.`);
      } else {
        await mm.syncAll();
        return notice('All marketplaces synced.');
      }
    } catch (error) {
      return failure(formatError(error));
    }
  }

  private async installPlugin(
    input: string,
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!input) {
      return failure('Usage: /marketplace install <plugin> or /marketplace install <marketplace>/<plugin>');
    }

    const mm = serviceRegistry.get('marketplace_manager');
    const pm = serviceRegistry.get('plugin_manager');
    if (!mm || !pm) return failure('Marketplace system not available');

    let marketplace: string;
    let pluginName: string;

    if (input.includes('/')) {
      const parts = input.split('/', 2);
      marketplace = parts[0] ?? '';
      pluginName = parts[1] ?? '';
    } else {
      // Auto-detect marketplace
      const available = await mm.listAvailablePlugins();
      const matches = available.filter(p => p.name === input);

      if (matches.length === 0) {
        return failure(`Plugin '${input}' not found in any marketplace`);
      }
      if (matches.length > 1) {
        const names = matches.map(m => `${m.marketplace}/${m.name}`).join(', ');
        return failure(
          `Plugin '${input}' found in multiple marketplaces: ${names}. Specify as marketplace/plugin.`
        );
      }

      marketplace = matches[0]!.marketplace;
      pluginName = input;
    }

    return this.askFirst(context, {
      question: `Install "${marketplace}/${pluginName}"?`,
      effect: 'A plugin can run its own servers on this computer, so install only what you trust.',
      verb: 'Install',
    }, () => this.install(pm, marketplace, pluginName, serviceRegistry));
  }

  private async install(
    pm: PluginManager,
    marketplace: string,
    pluginName: string,
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const result = await pm.install(marketplace, pluginName);
    if (!result.success) {
      return failure(result.error || 'Installation failed');
    }

    // Start MCP servers for the new plugin
    const lines: string[] = [`Installed **${pluginName}** v${result.version} from ${marketplace}.`];

    if (result.mcpConfig) {
      const mcpManager = serviceRegistry.get('mcp_server_manager');
      const toolManager = serviceRegistry.get('tool_manager');

      if (mcpManager) {
        // Convert PluginMCPConfig to MCPServerConfig format
        const serverConfigs: Record<string, MCPServerConfig> = {};
        for (const [key, entry] of Object.entries(result.mcpConfig)) {
          serverConfigs[key] = {
            transport: 'stdio',
            command: entry.command,
            args: entry.args,
            env: entry.env,
            enabled: true,
            autoStart: true,
            requiresConfirmation: true,
          };
        }

        mcpManager.addPluginServers(pluginName, serverConfigs);

        // Start the servers
        for (const serverKey of Object.keys(result.mcpConfig)) {
          try {
            const tools = await mcpManager.startServer(serverKey);
            if (toolManager && tools.length > 0) {
              toolManager.registerTools(tools);
            }
            lines.push(`  MCP server '${serverKey}' started with ${plural(tools.length, 'tool')}`);
          } catch (error) {
            lines.push(`  MCP server '${serverKey}' failed to start: ${formatError(error)}`);
          }
        }
      }
    }

    // Load skills
    const skillManager = serviceRegistry.get('skill_manager');
    if (skillManager) {
      try {
        await skillManager.loadPluginSkills(result.installPath, pluginName);
        lines.push('  Skills loaded');
      } catch {
        // Skills are optional
      }
    }

    return report(lines.join('\n'));
  }

  private async uninstallPlugin(
    input: string,
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!input) return failure('Usage: /marketplace uninstall <name>');

    const pm = serviceRegistry.get('plugin_manager');
    if (!pm) return failure('Plugin manager not available');

    // Installed keys include the marketplace. Runtime services use the bare name.
    const installed = pm.getInstalledPlugins();
    const plugin = installed.find(p => p.pluginKey === input || p.pluginName === input);
    if (!plugin) return failure("Plugin '" + input + "' is not installed");
    return this.askFirst(context, {
      question: `Uninstall "${plugin.pluginName}"?`,
      effect: 'Its commands, skills and servers are removed.',
      verb: 'Uninstall',
    }, () => this.uninstall(pm, plugin, serviceRegistry));
  }

  private async uninstall(
    pm: PluginManager,
    { pluginName, pluginKey }: { pluginName: string; pluginKey: string },
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    // Stop MCP servers first
    const mcpManager = serviceRegistry.get('mcp_server_manager');
    const toolManager = serviceRegistry.get('tool_manager');
    if (mcpManager) {
      const removed = await mcpManager.removePluginServers(pluginName);
      if (toolManager) {
        for (const entry of removed) {
          // Unregister all tools from this server
          for (const tool of entry.tools) {
            const toolName = `mcp-${toKebabCase(entry.serverKey)}-${toKebabCase(tool.name)}`;
            toolManager.unregisterTool(toolName);
          }
        }
      }
    }

    // Remove skills
    const skillManager = serviceRegistry.get('skill_manager');
    if (skillManager) {
      await skillManager.removePluginSkills(pluginName);
    }

    const result = await pm.uninstall(pluginKey);
    if (!result.success) {
      return failure(result.error || 'Uninstall failed');
    }

    return notice(`Plugin '${result.pluginName}' uninstalled.`);
  }

  private async updatePlugin(
    input: string,
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    const pm = serviceRegistry.get('plugin_manager');
    if (!pm) return failure('Plugin manager not available');

    const plugins = pm.getInstalledPlugins();
    if (input && !plugins.some(({ pluginKey, pluginName }) => pluginKey === input || pluginName === input)) {
      return failure(`Plugin '${input}' is not installed`);
    }
    if (!plugins.length) return report('No plugins installed.');
    return this.askFirst(context, {
      question: input ? `Update "${input}"?` : `Update ${plural(plugins.length, 'plugin')}?`,
      effect: 'The newest version replaces the installed one and can run its own code.',
      verb: 'Update',
    }, () => this.update(pm, input));
  }

  private async update(pm: PluginManager, input: string): Promise<CommandResult> {
    if (input) {
      const result = await pm.update(input);
      if (!result.success) {
        return failure(result.error || 'Update failed');
      }
      return notice(`Plugin '${result.pluginName}' updated to v${result.version}.`);
    }

    // Update all
    const plugins = pm.getInstalledPlugins();
    const lines: string[] = [];
    for (const plugin of plugins) {
      const result = await pm.update(plugin.pluginKey);
      if (result.success) {
        lines.push(`${result.pluginName}: updated to v${result.version}`);
      } else {
        lines.push(`${plugin.pluginName}: ${result.error || 'failed'}`);
      }
    }

    return report(lines.join('\n'));
  }

  private async showStatus(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const pm = serviceRegistry.get('plugin_manager');
    if (!pm) return failure('Plugin manager not available');

    const mcpManager = serviceRegistry.get('mcp_server_manager');
    const plugins = pm.getInstalledPlugins();

    if (plugins.length === 0) {
      return report(
        'No plugins installed. Use `/marketplace install <name>` to install one.'
      );
    }

    const lines: string[] = ['**Installed Plugins**', ''];

    for (const plugin of plugins) {
      const status = plugin.enabled ? 'enabled' : 'disabled';
      lines.push(`**${plugin.pluginName}** v${plugin.version} [${status}]`);
      lines.push(`  Marketplace: ${plugin.marketplace} | Installed: ${plugin.installedAt.split('T')[0]}`);

      // Show MCP server status
      if (mcpManager) {
        for (const serverName of mcpManager.getConfiguredServers()) {
          if (mcpManager.getServerPluginOwner(serverName) === plugin.pluginName) {
            const serverStatus = mcpManager.getServerStatus(serverName);
            const toolCount = serverStatus.toolCount ?? 0;
            lines.push(`  MCP: ${serverName} (${serverStatus.status}, ${toolCount} tools)`);
          }
        }
      }
      lines.push('');
    }

    return report(lines.join('\n'));
  }

  private async togglePlugin(
    input: string,
    enabled: boolean,
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    if (!input) return failure(`Usage: /marketplace ${enabled ? 'enable' : 'disable'} <name>`);

    const pm = serviceRegistry.get('plugin_manager');
    if (!pm) return failure('Plugin manager not available');

    const success = await pm.setEnabled(input, enabled);
    if (!success) {
      return failure(`Plugin '${input}' not found`);
    }

    const action = enabled ? 'enabled' : 'disabled';
    return report(`Plugin '${input}' ${action}. Restart to apply.`);
  }
}
