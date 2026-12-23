/**
 * MCPCommand - Manage MCP (Model Context Protocol) servers
 *
 * Handles MCP server lifecycle management with subcommand routing.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import { formatError } from '@utils/errorUtils.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';
import type { MCPServerManager } from '@mcp/MCPServerManager.js';
import { MCPServerStatus } from '@mcp/types.js';
import { applyConfigDefaults } from '@mcp/MCPConfig.js';
import { MCP_PRESETS, MCP_PRESET_ORDER, buildConfigFromPreset } from '@mcp/MCPPresets.js';
import { deriveServerName, parseKeyValuePairs, parseImportPayload, parseServerObject } from '@mcp/MCPServerSpec.js';
import type { ImportResult } from '@mcp/MCPServerSpec.js';
import { ActivityEventType } from '@shared/index.js';
import { addAndConnectServer, runServerAction } from '@mcp/serverActions.js';
import { plural } from '@ui/theme/format.js';
import { GLYPHS, SPINNERS } from '@ui/theme/glyphs.js';

export class MCPCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/mcp',
    description: 'View MCP status, browse tools and manage servers',
    helpCategory: 'MCP',
    subcommands: [
      { name: 'list', description: 'List configured servers with status' },
      { name: 'status', description: 'Detailed connection status' },
      { name: 'start', description: 'Connect and discover tools', args: '<name>' },
      { name: 'stop', description: 'Disconnect server', args: '<name>' },
      { name: 'restart', description: 'Restart server and refresh tools', args: '<name>' },
      { name: 'add', description: 'Add a server (URL, preset, key=value, or pasted JSON)', args: '[url|name]' },
      { name: 'import', description: 'Import servers from pasted MCP JSON', args: '<json>' },
      { name: 'remove', destructive: true, description: 'Remove server and config', args: '<name>' },
      { name: 'tools', description: 'List discovered tools', args: '[name]' },
    ],
    useYellowOutput: true,
  };

  static {
    CommandRegistry.register(MCPCommand.metadata);
  }

  readonly name = MCPCommand.metadata.name;
  readonly description = MCPCommand.metadata.description;
  protected readonly useYellowOutput = MCPCommand.metadata.useYellowOutput ?? false;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const argString = args.join(' ').trim();
    const parts = argString.split(/\s+/);
    const subcommand = parts[0];

    if (!subcommand) {
      if (!serviceRegistry.get('activity_stream')) return this.listServers(serviceRegistry);
      return this.emitActivityEvent(serviceRegistry, ActivityEventType.MCP_MANAGE_REQUEST, {});
    }

    const action = subcommand.toLowerCase();
    switch (action) {
      case 'list':
        return this.listServers(serviceRegistry);
      case 'status':
        return this.showStatus(serviceRegistry);
      case 'start':
      case 'stop':
      case 'restart':
      case 'remove': {
        const name = parts.slice(1).join(' ').trim();
        if (!name) return this.createError(`Server name required. Use \`/mcp ${action} <name>\``);
        try {
          return this.createConfirmation(await runServerAction(serviceRegistry, action, name));
        } catch (error) {
          return this.createError(`Failed to ${action} '${name}': ${formatError(error)}`);
        }
      }
      case 'add':
        return this.addServer(parts.slice(1), serviceRegistry);
      case 'import':
        return this.importServers(parts.slice(1).join(' ').trim(), serviceRegistry);
      case 'tools':
        return this.listTools(parts.slice(1).join(' ').trim(), serviceRegistry);
      default:
        return this.showHelp();
    }
  }

  private getManager(serviceRegistry: ServiceRegistry): MCPServerManager | null {
    return serviceRegistry.get('mcp_server_manager');
  }

  private async listServers(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const manager = this.getManager(serviceRegistry);
    if (!manager) return this.createError('MCP server management not available');

    const servers = manager.getConfiguredServers();
    if (servers.length === 0) {
      return this.createResponse('No MCP servers configured. Use `/mcp add <name>` to add one.');
    }

    let output = '## MCP Servers\n\n';
    output += '| Status | Name | Transport | Tools | Auto-Start |\n';
    output += '|--------|------|-----------|-------|------------|\n';

    for (const name of servers) {
      const status = manager.getServerStatus(name);
      const config = manager.getServerConfig(name);
      const defaults = config ? applyConfigDefaults(config) : null;

      const statusGlyph = this.statusGlyph(status.status);
      const transport = config?.transport ?? '?';
      const toolCount = status.toolCount !== undefined ? String(status.toolCount) : '-';
      const autoStart = !defaults?.enabled ? 'disabled' : defaults.autoStart ? 'yes' : 'no';

      output += `| ${statusGlyph} ${status.status} | ${name} | ${transport} | ${toolCount} | ${autoStart} |\n`;
    }

    return { handled: true, response: output };
  }

  private async showStatus(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const manager = this.getManager(serviceRegistry);
    if (!manager) return this.createError('MCP server management not available');

    const servers = manager.getConfiguredServers();
    if (servers.length === 0) {
      return this.createResponse('No MCP servers configured.');
    }

    let output = '## MCP Server Status\n\n';

    for (const name of servers) {
      const status = manager.getServerStatus(name);
      const config = manager.getServerConfig(name);

      output += `**${name}** ${this.statusGlyph(status.status)} ${status.status}\n`;

      if (config) {
        if (config.transport === 'stdio' && config.command) {
          output += `  Command: \`${config.command} ${(config.args ?? []).join(' ')}\`\n`;
        } else if (config.url) {
          output += `  URL: ${config.url}\n`;
        }
      }

      if (status.toolCount !== undefined) {
        output += `  Tools: ${status.toolCount}\n`;
      }
      if (status.error) {
        output += `  Error: ${status.error}\n`;
      }
      output += '\n';
    }

    return { handled: true, response: output };
  }

  private async addServer(
    args: string[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    if (args.length === 0) {
      if (!serviceRegistry.get('activity_stream')) return this.showPresets();
      return this.emitActivityEvent(serviceRegistry, ActivityEventType.MCP_MANAGE_REQUEST, { add: true });
    }

    const manager = this.getManager(serviceRegistry);
    if (!manager) return this.createError('MCP server management not available');

    // Pasted JSON as the first token (e.g. `/mcp add {"mcpServers": ...}`):
    // treat the whole thing as an import payload.
    const full = args.join(' ').trim();
    if (full.startsWith('{')) {
      return this.importServers(full, serviceRegistry);
    }

    const name = args[0]!;

    // `/mcp add https://host/mcp [name]` — connect now and save on success.
    if (/^https?:\/\//i.test(name)) {
      const parsed = parseServerObject({ url: name });
      if (!parsed.ok) return this.createError(parsed.errors.join(' '));
      const serverName = args[1] ?? deriveServerName(parsed.config);
      try {
        const { length } = await addAndConnectServer(serviceRegistry, serverName, parsed.config);
        return this.createConfirmation(
          `Added and connected '${serverName}' — ${plural(length, 'tool')} discovered`
        );
      } catch (error) {
        return this.createError(`Could not add '${serverName}': ${formatError(error)}`);
      }
    }

    // `/mcp add <name> {json}` — a single server object pasted from a README.
    const rest = args.slice(1).join(' ').trim();
    if (rest.startsWith('{')) {
      return this.importServers(rest, serviceRegistry, name);
    }

    // Check if name matches a preset
    const preset = MCP_PRESETS[name];
    if (preset) {
      const extraArg = args[1];

      // Preset requires input but none provided — show usage
      if (preset.needsPath && !extraArg) {
        return this.createError(
          `The '${name}' server requires a directory path.\n` +
          `Usage: \`/mcp add ${name} /path/to/directory\``
        );
      }
      const path = preset.needsPath ? extraArg : undefined;
      const config = buildConfigFromPreset(preset, path);

      try {
        await manager.addServerConfig(name, config);
        const autoNote = config.autoStart ? ' (auto-start enabled)' : '';
        let response = `Added MCP server '${name}'${autoNote}`;
        if (config.autoStart) {
          response += `\nIt will connect automatically on next startup. To connect now: \`/mcp start ${name}\``;
        } else {
          response += `\nUse \`/mcp start ${name}\` to connect.`;
        }
        return this.createResponse(response);
      } catch (error) {
        return this.createError(`Failed to add server: ${formatError(error)}`);
      }
    }

    // Not a preset — parse key=value pairs for custom config
    if (args.length < 2) {
      return this.createError(
        `Custom server '${name}' needs a command or url.\n` +
        `Usage: \`/mcp add ${name} command=npx args=-y,@scope/server\`\n` +
        `Or paste JSON: \`/mcp add ${name} {"command": "npx", "args": ["-y", "@scope/server"]}\``
      );
    }

    const parsed = parseKeyValuePairs(args.slice(1));
    if (!parsed.ok) {
      return this.createError(
        `Could not add '${name}':\n` +
        parsed.errors.map(e => `  • ${e}`).join('\n')
      );
    }

    try {
      await manager.addServerConfig(name, parsed.config);
      let response = `Added MCP server '${name}' (${parsed.config.transport})`;
      if (parsed.config.command) {
        const cmdLine = [parsed.config.command, ...(parsed.config.args ?? [])].join(' ').trim();
        response += ` — \`${cmdLine}\``;
      }
      if (parsed.config.url) response += ` — url: ${parsed.config.url}`;
      for (const w of parsed.warnings) response += `\n⚠ ${w}`;
      response += `\nUse \`/mcp start ${name}\` to connect.`;
      return this.createResponse(response);
    } catch (error) {
      return this.createError(`Failed to add server: ${formatError(error)}`);
    }
  }

  /**
   * Import one or more servers from a pasted JSON payload — the standard
   * `{ "mcpServers": { ... } }` block from any server's docs, our native
   * `{ "servers": { ... } }`, or a single bare server object (named via
   * `fallbackName`). Valid servers are added; per-server errors are reported.
   */
  private async importServers(
    jsonText: string,
    serviceRegistry: ServiceRegistry,
    fallbackName?: string
  ): Promise<CommandResult> {
    if (!jsonText) {
      return this.createError(
        'Paste an MCP JSON config. Example:\n' +
        '`/mcp import {"mcpServers": {"memory": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"]}}}`'
      );
    }

    const manager = this.getManager(serviceRegistry);
    if (!manager) return this.createError('MCP server management not available');

    let payload: unknown;
    try {
      payload = JSON.parse(jsonText);
    } catch (error) {
      return this.createError(`That is not valid JSON: ${formatError(error)}`);
    }

    const result: ImportResult = parseImportPayload(payload, fallbackName);

    const serverNames = Object.keys(result.servers);
    if (serverNames.length === 0 && Object.keys(result.errors).length === 0) {
      return this.createError('No servers found in that payload.');
    }

    // Persist each valid server (addServerConfig re-validates at the boundary).
    const added: string[] = [];
    for (const serverName of serverNames) {
      try {
        await manager.addServerConfig(serverName, result.servers[serverName]!);
        added.push(serverName);
      } catch (error) {
        (result.errors[serverName] ??= []).push(formatError(error));
      }
    }

    let output = '';
    if (added.length > 0) {
      output += `Added ${plural(added.length, 'MCP server')}: ${added.map(n => `**${n}**`).join(', ')}\n`;
      for (const serverName of added) {
        const warnings = result.warnings[serverName];
        if (warnings) for (const w of warnings) output += `  ⚠ ${serverName}: ${w}\n`;
      }
      output += `Use \`/mcp start <name>\` to connect.\n`;
    }

    const failed = Object.keys(result.errors).filter(n => !added.includes(n));
    if (failed.length > 0) {
      output += output ? '\n' : '';
      output += `Could not add ${plural(failed.length, 'server')}:\n`;
      for (const serverName of failed) {
        const label = serverName === '_' ? '' : `${serverName}: `;
        for (const e of result.errors[serverName]!) {
          output += `  • ${label}${e}\n`;
        }
      }
    }

    return added.length > 0
      ? this.createResponse(output.trimEnd())
      : this.createError(output.trimEnd());
  }

  private showPresets(): CommandResult {
    let output = '## Add MCP Server\n\n';
    output += '**Quick setup from presets:**\n\n';

    for (const key of MCP_PRESET_ORDER) {
      const preset = MCP_PRESETS[key];
      if (!preset) continue;

      let example = `/mcp add ${key}`;
      if (preset.needsPath) example += ` ${preset.pathHint || '/path'}`;

      output += `\`${example}\`\n`;
      output += `  ${preset.description}\n\n`;
    }

    output += '**Custom server (key=value):**\n';
    output += '`/mcp add https://host/mcp [name]` connects to a remote server and saves it.\n';
    output += '`/mcp add <name> command=<cmd> args=<a1>,<a2>`\n\n';

    output += '**Paste JSON from a compatible server\'s docs:**\n';
    output += '`/mcp import {"mcpServers": {"memory": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"]}}}`\n';

    return { handled: true, response: output };
  }

  private async listTools(
    name: string,
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const manager = this.getManager(serviceRegistry);
    if (!manager) return this.createError('MCP server management not available');

    const servers = name ? [name] : manager.getConfiguredServers();
    let output = '## MCP Tools\n\n';
    let totalTools = 0;

    for (const serverName of servers) {
      const status = manager.getServerStatus(serverName);
      if (status.status !== MCPServerStatus.CONNECTED) {
        output += `**${serverName}** — not connected\n\n`;
        continue;
      }

      const tools = manager.getDiscoveredTools(serverName);
      if (tools.length === 0) {
        output += `**${serverName}** — no tools\n\n`;
        continue;
      }

      output += `**${serverName}** (${tools.length} tools)\n\n`;
      output += '| Tool | Description |\n';
      output += '|------|-------------|\n';

      for (const tool of tools) {
        output += `| ${tool.name} | ${tool.description} |\n`;
        totalTools++;
      }
      output += '\n';
    }

    if (totalTools === 0 && !name) {
      output += 'No tools discovered. Start a server with `/mcp start <name>` first.\n';
    }

    return { handled: true, response: output };
  }

  private statusGlyph(status: MCPServerStatus): string {
    switch (status) {
      case MCPServerStatus.CONNECTED: return GLYPHS.done;
      case MCPServerStatus.CONNECTING: return SPINNERS.arc[0];
      case MCPServerStatus.ERROR: return GLYPHS.failed;
      case MCPServerStatus.DISCONNECTED: return GLYPHS.waiting;
    }
  }

  private showHelp(): CommandResult {
    const meta = MCPCommand.metadata;
    const lines = meta.subcommands!.map(sub => {
      const cmd = sub.args
        ? `${meta.name} ${sub.name} ${sub.args}`
        : `${meta.name} ${sub.name}`;
      return `\`${cmd}\`  ${sub.description}`;
    });

    return {
      handled: true,
      response: `**${meta.description}**\n${lines.join('\n')}`,
    };
  }
}
