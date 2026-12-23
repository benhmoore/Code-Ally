import { mcpCommand } from '@agent/commands/MCPCommand.js';
import { applyConfigDefaults, type MCPServerConfig } from '@mcp/MCPConfig.js';
import { MCP_PRESETS, MCP_PRESET_ORDER, buildConfigFromPreset } from '@mcp/MCPPresets.js';
import type { MCPServerManager } from '@mcp/MCPServerManager.js';
import { parseImportPayload, parseServerText } from '@mcp/MCPServerSpec.js';
import { runServerAction, type ServerAction } from '@mcp/serverActions.js';
import { MCPServerStatus, type MCPToolDefinition } from '@mcp/types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { formatError } from '@utils/errorUtils.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { plural, SEPARATOR } from '@utils/format.js';
import { commandLine } from '@utils/shellWords.js';
import { question, runCommand, type SurfaceContext } from './context.js';

type Context = Pick<SurfaceContext, 'registry'>;

function managerOf(registry: ServiceRegistry): MCPServerManager {
  const manager = registry.get('mcp_server_manager');
  if (!manager) throw new Error('MCP servers are unavailable');
  return manager;
}

function settings(config: MCPServerConfig): string {
  const { transport, enabled, autoStart, requiresConfirmation } = applyConfigDefaults(config);
  const startup = !enabled ? 'disabled' : autoStart ? 'auto-start' : 'manual start';
  return [transport, startup, requiresConfirmation ? 'asks before use' : 'does not ask before use'].join(SEPARATOR);
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`That is not valid JSON: ${formatError(error)}`, { cause: error });
  }
}

export const mcpPage = ({ registry }: Context): PageSource => ({
  subject: 'MCP servers',
  subscribe: changed => managerOf(registry).subscribeStatus(changed),
  load: () => {
    const manager = managerOf(registry);
    const servers = manager.getConfiguredServers().map(name => ({ name, ...manager.getServerStatus(name) }));
    const connected = servers.filter(({ status }) => status === MCPServerStatus.CONNECTED).length;
    return {
      kind: 'list',
      title: 'MCP servers',
      meta: servers.length ? `${connected} of ${servers.length} connected` : undefined,
      empty: 'No servers yet. A server gives Ally more tools.',
      rows: servers.map(({ name, status, toolCount, error }) => ({
        id: `server:${name}`,
        label: name,
        meta: [status, toolCount !== undefined && plural(toolCount, 'tool')],
        detail: error || settings(manager.getServerConfig(name)!),
        open: { verb: 'open', page: serverPage(registry, name) },
      })),
      actions: [
        { id: 'add', label: 'Add a server…', open: { verb: 'add', page: addServerPage({ registry }) } },
      ],
    };
  },
});

type Schema = { type?: unknown; description?: unknown; properties?: Record<string, Schema>; required?: string[]; enum?: unknown[] };

/** What a tool says about itself, as the model reads it. */
const toolPage = ({ name, description, inputSchema }: MCPToolDefinition): PageSource => page('tool', () => {
  const { properties = {}, required = [] } = inputSchema as Schema;
  const args = Object.entries(properties).map(([arg, { type, description: about, enum: choices }]) => {
    const kind = [choices ? `one of ${choices.join(', ')}` : type, !required.includes(arg) && 'optional'].flat().filter(Boolean).join(', ');
    return `- **${arg}**${kind && ` (${kind})`}${about ? `: ${String(about)}` : ''}`;
  });
  return { kind: 'report', title: name, body: { markdown: [
    description || 'No description', '', ...(args.length ? ['**Arguments**', '', ...args] : ['It takes no arguments.']),
  ].join('\n') } };
});

const serverPage = (registry: ServiceRegistry, name: string): PageSource => ({
  subject: `"${name}"`,
  subscribe: changed => managerOf(registry).subscribeStatus(changed),
  load: () => {
    const manager = managerOf(registry);
    const config = manager.getServerConfig(name);
    if (!config) throw new Error('This server is no longer configured');
    const { status, error, details, toolCount } = manager.getServerStatus(name);
    const source = manager.getServerSource(name);
    const action = (id: ServerAction, label: string, verb: string): Row => {
      const connects = id === 'start' || id === 'restart';
      return {
        id, label,
        run: {
          label: verb,
          // It can wait for a sign-in in the browser.
          abortable: connects,
          run: async (_, signal) => {
            const cancel = () => manager.cancelConnect(name);
            if (connects) signal.addEventListener('abort', cancel, { once: true });
            try {
              return { to: 'stay', notice: await runServerAction(registry, id, name) };
            } catch (error) {
              // The page itself says why.
              if (signal.aborted || !manager.getServerStatus(name).error) throw error;
              return { to: 'stay', notice: `Could not connect to ${name}`, failed: true };
            } finally {
              signal.removeEventListener('abort', cancel);
            }
          },
        },
      };
    };
    const rows: Row[] = [];
    if (status === MCPServerStatus.CONNECTED) {
      rows.push(
        { id: 'tools', label: 'Tools', meta: String(toolCount ?? 0), open: { verb: 'browse', page: page('tools', () => ({
          kind: 'list',
          title: `Tools of ${name}`,
          empty: 'This server offers no tools.',
          rows: manager.getDiscoveredTools(name).map(tool => ({ id: tool.name, label: tool.name, detail: tool.description || 'No description', open: { verb: 'read', page: toolPage(tool) } })),
        })) } },
        action('restart', 'Reconnect and refresh the tools', 'reconnect'),
        action('stop', 'Disconnect', 'disconnect'),
      );
    } else if (status === MCPServerStatus.CONNECTING) {
      rows.push(action('stop', 'Cancel the connection', 'cancel'));
    } else {
      rows.push(action('start', error ? 'Try to connect again' : 'Connect', 'connect'));
      if (details) rows.push({ id: 'details', label: 'Error details', open: { verb: 'read', page: page('details', () => ({
        kind: 'report', title: `Error details of ${name}`, body: { text: manager.getServerStatus(name).details ?? details },
      })) } });
    }
    if (source === 'user' && status !== MCPServerStatus.CONNECTING) {
      const autoStart = !(config.autoStart && config.enabled !== false);
      rows.push(
        { id: 'startup', label: autoStart ? 'Turn on auto-start' : 'Turn off auto-start', run: { label: 'save', run: async () => {
          await manager.addServerConfig(name, { ...config, autoStart, enabled: true });
          return { to: 'stay', notice: autoStart ? `${name} connects at the next launch` : `${name} no longer connects by itself` };
        } } },
        { id: 'remove', label: 'Remove…', danger: true,
          run: { label: 'review', run: () => runCommand(registry, mcpCommand, 'remove', { name }, 'root') } },
      );
    }
    return { kind: 'list', title: name, meta: status, text: error, facts: [{ label: source === 'user' ? 'For every project' : 'From this project', value: settings(config) }], rows: [], actions: rows };
  },
});

/** Check new servers before anything is saved or started. */
function reviewServers(registry: ServiceRegistry, servers: Record<string, MCPServerConfig>, preset = false): PageSource {
  const manager = managerOf(registry);
  const entries = Object.entries(servers);
  if (!entries.length) throw new Error('No servers found');
  for (const [name] of entries) {
    if (!name.trim()) throw new Error('The server needs a name');
    if (!preset && manager.getServerConfig(name)) throw new Error(`Server "${name}" already exists`);
  }
  const names = entries.map(([name]) => name).join(', ');
  return page('server', () => ({
    kind: 'report',
    title: entries.length === 1 ? `Add "${names}"?` : `Add ${entries.length} servers?`,
    text: 'A server runs with your permissions, so add only servers you trust.',
    // In full, however long: this is what someone agrees to run.
    body: { sections: entries.map(([name, config]) => ({ title: name, rows: [
      config.command
        ? { label: 'Command', value: commandLine([config.command, ...config.args ?? []]) }
        : { label: 'Host', value: new URL(config.url!).host },
      ...(config.env ? [{ label: 'Environment', value: Object.keys(config.env).join(', ') }] : []),
      { label: 'Settings', value: settings(config) },
    ] })) },
    rows: [
      { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
      { id: 'save', label: 'Add', run: { label: 'add', run: async () => {
        await manager.saveServers(servers, { createOnly: true });
        return { to: 'root', select: `server:${entries[0]![0]}`, notice: `Added ${names}. Open it to connect.` };
      } } },
    ],
  }));
}

export const addServerPage = ({ registry }: Context): PageSource => page('server presets', () => {
  const manager = managerOf(registry);
  return {
    kind: 'list',
    title: 'Add an MCP server',
    rows: [
      ...MCP_PRESET_ORDER.filter(name => !manager.getServerConfig(name)).map((name): Row => {
        const preset = MCP_PRESETS[name]!;
        const review = (path?: string) => reviewServers(registry, { [name]: buildConfigFromPreset(preset, path) }, true);
        return {
          id: name, label: preset.displayName, meta: preset.description,
          open: { verb: 'choose', page: preset.needsPath
            ? question('Folder it may use', { example: preset.pathHint },
              { label: 'continue', run: async path => ({ to: 'page', page: review(path) }) })
            : review() },
        };
      }),
      { id: 'custom', label: 'Another server…', meta: 'by URL, command or JSON', open: { verb: 'choose', page: question(
        'Name of the server', { example: 'my-server' }, { label: 'continue', run: async name => ({ to: 'page', page: question(
          `Where is "${name}"?`,
          { label: 'URL, or the command that starts it', example: 'npx -y @scope/server', hint: 'JSON from its documentation works too',
            validate: text => { const parsed = parseServerText(text); return parsed.ok ? undefined : parsed.errors.join('. '); } },
          { label: 'continue', run: async value => {
            const result = parseServerText(value);
            if (!result.ok) throw new Error(result.errors.join('. '));
            return { to: 'page', page: reviewServers(registry, { [name]: result.config }) };
          } },
        ) }) },
      ) } },
      { id: 'import', label: 'Import JSON…', meta: 'one or more servers at once', open: { verb: 'choose', page: question(
        'Paste an MCP configuration', { label: 'Configuration', example: '{"mcpServers": {…}}', multiline: true }, { label: 'continue', run: async value => {
          const result = parseImportPayload(json(value));
          for (const [name, errors] of Object.entries(result.errors)) throw new Error(`${name === '_' ? '' : `${name}: `}${errors.join('. ')}`);
          return { to: 'page', page: reviewServers(registry, result.servers) };
        } },
      ) } },
    ],
  };
});
