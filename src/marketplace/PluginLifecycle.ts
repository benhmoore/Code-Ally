/**
 * Brings what a plugin has into the session and takes it out again: commands,
 * skills, MCP servers and hooks. Launch and `/marketplace` both do it here, so
 * a change to a plugin counts at once.
 */
import { loadHooksConfig } from '../hooks/HooksConfigLoader.js';
import type { ResolvedHooksConfig } from '../hooks/types.js';
import type { MCPServerConfig } from '../mcp/MCPConfig.js';
import { parseServerObject } from '../mcp/MCPServerSpec.js';
import { runServerAction, unregisterServerTools } from '../mcp/serverActions.js';
import { logger } from '../services/Logger.js';
import type { ServiceRegistry } from '../services/ServiceRegistry.js';
import { formatError } from '../utils/errorUtils.js';
import { loadPluginCommands } from './MarkdownCommandLoader.js';
import type { PluginManager } from './PluginManager.js';
import type { PluginInstallResult } from './types.js';

export type InstalledPlugin = ReturnType<PluginManager['getInstalledPlugins']>[number];

/** What a plugin brought into the session. */
export interface PluginParts {
  commands: string[];
  skills: number;
  servers: string[];
  /** What could not be used, and why. */
  problems: string[];
}

export interface PluginUpdate extends Partial<PluginParts> {
  plugin: InstalledPlugin;
  /** False when it is the newest version already. */
  changed: boolean;
}

export class PluginLifecycle {
  private readonly commandsOf = new Map<string, string[]>();

  constructor(
    private readonly registry: ServiceRegistry,
    /** Adds hooks of its own to those of the profile and the plugins. */
    private readonly settingsFile?: string,
  ) {}

  /** At launch. Their servers are started together with those of the user. */
  async load(): Promise<void> {
    for (const plugin of this.plugins.getEnabledPlugins()) {
      const { problems } = await this.bring(plugin);
      for (const problem of problems) logger.warn(`[PLUGINS] ${plugin.pluginName}: ${problem}`);
    }
  }

  loadHooks(): Promise<ResolvedHooksConfig> {
    return loadHooksConfig({
      configManager: this.registry.get('config_manager'), pluginManager: this.plugins, settingsFile: this.settingsFile,
    });
  }

  /** By its key, or by its name where that is enough. */
  find(name: string): InstalledPlugin | undefined {
    const installed = this.plugins.getInstalledPlugins();
    return installed.find(({ pluginKey }) => pluginKey === name) ?? installed.find(({ pluginName }) => pluginName === name);
  }

  async install(marketplace: string, name: string): Promise<PluginUpdate & PluginParts> {
    const existing = this.find(name);
    // Its commands, skills and servers are known by the name of the plugin.
    if (existing && existing.marketplace !== marketplace) {
      throw new Error(`A plugin "${name}" is installed from ${existing.marketplace}. Remove it first.`);
    }
    const { changed } = succeeded(await this.plugins.install(marketplace, name));
    const key = `${name}@${marketplace}`;
    await this.plugins.setEnabled(key, true);
    if (existing) await this.takeOut(existing);
    return { ...await this.bringNow(this.required(key)), changed: changed !== false };
  }

  async enable(plugin: InstalledPlugin): Promise<PluginUpdate & PluginParts> {
    await this.plugins.setEnabled(plugin.pluginKey, true);
    await this.takeOut(plugin);
    return { ...await this.bringNow(this.required(plugin.pluginKey)), changed: true };
  }

  async disable(plugin: InstalledPlugin): Promise<void> {
    await this.plugins.setEnabled(plugin.pluginKey, false);
    await this.takeOut(plugin);
    await this.useHooks();
  }

  async update({ pluginKey }: InstalledPlugin): Promise<PluginUpdate> {
    const before = this.required(pluginKey);
    const { changed } = succeeded(await this.plugins.update(pluginKey));
    const plugin = this.required(pluginKey);
    if (!changed || !plugin.enabled) return { plugin, changed: !!changed };
    await this.takeOut(before);
    return { ...await this.bringNow(plugin), changed: true };
  }

  async remove(plugin: InstalledPlugin): Promise<void> {
    // First, because its servers run from the folder that is deleted.
    await this.takeOut(plugin);
    const { success, error } = await this.plugins.uninstall(plugin.pluginKey);
    await this.useHooks();
    if (!success) throw new Error(error ?? `"${plugin.pluginName}" could not be removed`);
  }

  private get plugins(): PluginManager {
    return this.registry.getRequired('plugin_manager');
  }

  private required(key: string): InstalledPlugin {
    const plugin = this.find(key);
    if (!plugin) throw new Error(`"${key}" is not installed`);
    return plugin;
  }

  private async bringNow(plugin: InstalledPlugin): Promise<PluginParts & { plugin: InstalledPlugin }> {
    const parts = await this.bring(plugin);
    await this.useHooks();
    const failures = await Promise.all(parts.servers.map(async name => {
      try {
        await runServerAction(this.registry, 'start', name);
        return [];
      } catch (error) {
        return [`The server ${name} did not start: ${formatError(error)}`];
      }
    }));
    return { ...parts, problems: [...parts.problems, ...failures.flat()], plugin };
  }

  private async bring({ installPath, pluginName }: InstalledPlugin): Promise<PluginParts> {
    const problems: string[] = [];
    const commandRegistry = this.registry.getRequired('command_registry');
    const commands: string[] = [];
    for (const command of await loadPluginCommands(installPath, pluginName)) {
      if (commandRegistry.add(command)) commands.push(command.name);
      else problems.push(`Another command is named /${command.name} already`);
    }
    this.commandsOf.set(pluginName, commands);

    const skills = await this.registry.getRequired('skill_manager').loadPluginSkills(installPath, pluginName);

    const configs: Record<string, MCPServerConfig> = {};
    for (const [name, server] of Object.entries(await this.plugins.getPluginMCPConfig(installPath))) {
      const parsed = parseServerObject(server);
      if (parsed.ok) configs[name] = { ...parsed.config, requiresConfirmation: true };
      else problems.push(`The server ${name} is not set up correctly: ${parsed.errors.join('; ')}`);
    }
    const taken = this.registry.getRequired('mcp_server_manager').addPluginServers(pluginName, configs);
    problems.push(...taken.map(name => `Another server is named ${name} already`));
    return { commands, skills, servers: Object.keys(configs).filter(name => !taken.includes(name)), problems };
  }

  private async takeOut({ pluginName }: InstalledPlugin): Promise<void> {
    const commandRegistry = this.registry.getRequired('command_registry');
    for (const name of this.commandsOf.get(pluginName) ?? []) commandRegistry.remove(name);
    this.commandsOf.delete(pluginName);
    this.registry.getRequired('skill_manager').removePluginSkills(pluginName);
    for (const name of await this.registry.getRequired('mcp_server_manager').removePluginServers(pluginName)) {
      unregisterServerTools(this.registry, name);
    }
  }

  private async useHooks(): Promise<void> {
    this.registry.get('hook_runner')?.configure(await this.loadHooks());
  }
}

function succeeded(result: PluginInstallResult): PluginInstallResult {
  if (!result.success) throw new Error(result.error ?? `"${result.pluginName}" could not be installed`);
  return result;
}
