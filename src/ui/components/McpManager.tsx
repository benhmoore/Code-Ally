import React, { useEffect, useReducer } from 'react';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { applyConfigDefaults, type MCPServerConfig } from '@mcp/MCPConfig.js';
import { MCP_PRESETS, MCP_PRESET_ORDER, buildConfigFromPreset } from '@mcp/MCPPresets.js';
import { parseImportPayload, parseKeyValuePairs, parseServerObject } from '@mcp/MCPServerSpec.js';
import { runServerAction, type ServerAction } from '@mcp/serverActions.js';
import { MCPServerStatus } from '@mcp/types.js';
import { ManagementMenu, type MenuPage, type MenuRow } from './ManagementMenu.js';
import { plural } from '../theme/format.js';

function field(title: string, placeholder: string, next: (value: string) => MenuPage): MenuPage {
  return { title, rows: [], input: { placeholder, next } };
}

function settings(config: MCPServerConfig): string {
  const { transport, enabled, autoStart, requiresConfirmation } = applyConfigDefaults(config);
  const startup = !enabled ? 'disabled' : autoStart ? 'auto-start' : 'manual start';
  return [transport, startup, requiresConfirmation ? 'ask before use' : 'no confirmation'].join(' · ');
}

export function mcpMenu(registry: ServiceRegistry): MenuPage {
  const manager = registry.get('mcp_server_manager');
  if (!manager) return { title: 'MCP servers', description: 'Management unavailable', rows: [] };
  const names = manager.getConfiguredServers();
  const connected = names.filter(name => manager.getServerStatus(name).status === MCPServerStatus.CONNECTED);

  const review = (servers: Record<string, MCPServerConfig>, preset = false): MenuPage => {
    const entries = Object.entries(servers);
    if (!entries.length) throw new Error('No servers found.');
    for (const [name] of entries) {
      if (!name.trim()) throw new Error('Server name is required.');
      if (!preset && manager.getServerConfig(name)) throw new Error(`Server “${name}” already exists.`);
    }
    return {
      title: 'Review profile changes',
      description: 'Only add servers you trust. Auto-start runs on next launch.',
      rows: [
        ...entries.map(([name, config]) => ({
          id: 'review:' + name,
          label: name + ' · ' + (config.command ?? new URL(config.url!).host),
          detail: settings(config),
        })),
        {
          id: 'save',
          label: entries.length === 1 ? 'Save server' : `Save ${entries.length} servers`,
          after: { root: true, select: 'server:' + entries[0]![0] },
          run: async () => {
            await manager.saveServers(servers, { createOnly: true });
            return `Saved ${entries.map(([name]) => name).join(', ')}. Select a server to connect.`;
          },
        },
      ],
    };
  };

  const add = (): MenuPage => ({
    title: 'Add MCP server',
    rows: [
      ...MCP_PRESET_ORDER.filter(name => !manager.getServerConfig(name)).map(name => {
        const preset = MCP_PRESETS[name]!;
        const prepare = (path?: string) => review({ [name]: buildConfigFromPreset(preset, path) }, true);
        return {
          id: name,
          label: preset.displayName,
          detail: preset.description,
          open: () => (preset.needsPath ? field('Allowed directory', preset.pathHint ?? '/path', prepare) : prepare()),
        };
      }),
      {
        id: 'custom',
        label: 'Custom server',
        detail: 'Enter a name, then a URL, key=value options or JSON.',
        open: () =>
          field('Server name', 'my-server', name =>
            field('URL, options or server JSON', 'https://host/mcp or command=npx args=-y,@scope/server', value => {
              const result = value.startsWith('{')
                ? parseServerObject(JSON.parse(value))
                : /^https?:\/\//i.test(value)
                  ? parseServerObject({ url: value })
                  : parseKeyValuePairs(value.split(/\s+/));
              if (!result.ok) throw new Error(result.errors.join(' '));
              return review({ [name]: result.config });
            })
          ),
      },
      {
        id: 'import',
        label: 'Import JSON',
        detail: 'Paste a block containing one or more servers.',
        open: () =>
          field('Paste MCP configuration', '{"mcpServers": {…}}', value => {
            const result = parseImportPayload(JSON.parse(value));
            for (const [name, errors] of Object.entries(result.errors))
              throw new Error(`${name} — ${errors.join(' ')}`);
            return review(result.servers);
          }),
      },
    ],
  });

  const server = (name: string): MenuPage => {
    const config = manager.getServerConfig(name);
    if (!config) return { title: name, description: 'Server no longer configured.', rows: [] };
    const { status, error, toolCount } = manager.getServerStatus(name);
    const source = manager.getServerSource(name);
    const action = (id: ServerAction, label: string, detail?: string): MenuRow => ({
      id,
      label,
      detail,
      run: () => runServerAction(registry, id, name),
      ...((id === 'start' || id === 'restart') && { cancel: () => manager.cancelConnect(name) }),
    });
    const rows: MenuRow[] = [];
    if (status === MCPServerStatus.CONNECTED) {
      rows.push(
        {
          id: 'tools',
          label: `Browse tools (${toolCount ?? 0})`,
          open: () => ({
            title: name,
            meta: 'Discovered tools',
            description: manager.getDiscoveredTools(name).length ? undefined : 'No tools discovered.',
            rows: manager.getDiscoveredTools(name).map(tool => ({
              id: tool.name,
              label: tool.name,
              detail: tool.description || 'No description available.',
            })),
          }),
        },
        action('restart', 'Restart and refresh tools'),
        action('stop', 'Disconnect')
      );
    } else if (status === MCPServerStatus.CONNECTING) {
      rows.push(action('stop', 'Cancel connection'));
    } else {
      rows.push(action('start', error ? 'Retry connection' : 'Connect', error));
    }
    if (source === 'profile' && status !== MCPServerStatus.CONNECTING) {
      rows.push(
        {
          id: 'startup',
          label: config.autoStart && config.enabled !== false ? 'Turn off auto-start' : 'Turn on auto-start',
          run: async () => {
            const autoStart = !config.autoStart || config.enabled === false;
            await manager.addServerConfig(name, { ...config, autoStart, enabled: true });
            return autoStart ? 'Will connect on next launch.' : 'Start manually on next launch.';
          },
        },
        {
          id: 'remove',
          label: 'Remove server…',
          danger: true,
          open: () => ({
            title: `Remove ${name}?`,
            description: 'Disconnect and delete this server from your profile.',
            rows: [
              { id: 'cancel', label: 'Cancel', back: true },
              { ...action('remove', 'Remove from profile'), danger: true, after: { root: true } },
            ],
          }),
        }
      );
    }
    return { title: name, meta: status, description: `${source} · ${settings(config)}`, rows };
  };
  return {
    title: 'MCP servers',
    meta: `${connected.length}/${names.length} connected`,
    description: names.length ? undefined : 'No servers configured yet.',
    rows: [
      ...names.map(name => {
        const { status, toolCount, error } = manager.getServerStatus(name);
        const count = toolCount === undefined ? '' : ` · ${plural(toolCount, 'tool')}`;
        return {
          id: 'server:' + name,
          label: `${status} · ${name}${count}`,
          danger: !!error,
          detail: error || settings(manager.getServerConfig(name)!),
          open: () => server(name),
        };
      }),
      { id: 'add', label: '+ Add server', open: add },
    ],
  };
}

export function McpManager({
  registry,
  onClose,
  add,
}: {
  registry: ServiceRegistry;
  onClose: () => void;
  add?: boolean;
}) {
  const manager = registry.get('mcp_server_manager');
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => manager?.subscribeStatus(refresh), [manager]);
  return <ManagementMenu initialRow={add ? 'add' : undefined} root={() => mcpMenu(registry)} onClose={onClose} />;
}
