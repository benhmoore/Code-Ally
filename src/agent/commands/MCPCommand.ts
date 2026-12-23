import type { MCPServerConfig } from '@mcp/MCPConfig.js';
import { applyConfigDefaults } from '@mcp/MCPConfig.js';
import { MCP_PRESETS, buildConfigFromPreset } from '@mcp/MCPPresets.js';
import { deriveServerName, parseImportPayload, parseKeyValuePairs, parseServerObject, type ParseResult } from '@mcp/MCPServerSpec.js';
import { addAndConnectServer, runServerAction, type ServerAction } from '@mcp/serverActions.js';
import { MCPServerStatus } from '@mcp/types.js';
import { plural } from '@ui/theme/format.js';
import { formatError } from '@utils/errorUtils.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { tokenize, unquote } from './parseArgs.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const serversOf = (context: CommandContext) => service(context, 'mcp_server_manager', 'The list of MCP servers');
const NAME = { name: 'name', rest: true, complete: 'mcp-server' } as const;
const EXAMPLE = '{"mcpServers": {"memory": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"]}}}';

const list = (_: unknown, context: CommandContext): CommandResult => {
  const servers = serversOf(context);
  const names = servers.getConfiguredServers();
  if (!names.length) return report('No MCP servers yet. Use `/mcp add` to add one.');
  return report(['**MCP servers**', '', ...names.flatMap(name => {
    const { status, toolCount, error } = servers.getServerStatus(name);
    const { transport, command, args = [], url, enabled, autoStart } = applyConfigDefaults(servers.getServerConfig(name)!);
    return [
      `**${name}** (${status}${toolCount === undefined ? '' : `, ${plural(toolCount, 'tool')}`})`,
      transport === 'stdio' ? `- Command: \`${[command, ...args].join(' ')}\`` : `- URL: ${url}`,
      `- Starts: ${!enabled ? 'never, as it is disabled' : autoStart ? 'with Ally' : 'when you start it'}`,
      ...(error ? [`- Error: ${error}`] : []),
      '',
    ];
  })].join('\n').trimEnd());
};

/** Do something to a server that has to be there. */
function act(verb: ServerAction, name: string, context: CommandContext): CommandResult | Promise<CommandResult> {
  if (!serversOf(context).getServerConfig(name)) return failure(`No MCP server "${name}". Use /mcp to see them.`);
  const run = async () => notice(await runServerAction(context.registry, verb, name));
  return verb === 'remove'
    ? ask({ question: `Remove server "${name}"?`, effect: 'It is disconnected and deleted from your profile.', verb: 'Remove' }, run)
    : run();
}

/** A URL, the name of a preset, `key=value` pairs, or JSON from the documentation of a server. */
async function add(typed: string, context: CommandContext): Promise<CommandResult> {
  if (typed.startsWith('{')) return importServers(typed, context);
  const [first, ...others] = tokenize(typed);
  const name = first!.value;
  const rest = typed.slice(first!.end).trim();

  if (/^https?:\/\//i.test(name)) {
    const parsed = parseServerObject({ url: name });
    if (!parsed.ok) return failure(parsed.errors.join('. '));
    const serverName = others[0]?.value ?? deriveServerName(parsed.config);
    const { length } = await addAndConnectServer(context.registry, serverName, parsed.config);
    return notice(`Added ${serverName}, which has ${plural(length, 'tool')}`);
  }
  if (rest.startsWith('{')) return importServers(rest, context, name);

  const preset = Object.hasOwn(MCP_PRESETS, name) ? MCP_PRESETS[name] : undefined;
  if (preset && !rest.includes('=')) {
    if (preset.needsPath && !rest) return failure(`The ${name} server needs a folder`, `/mcp add ${name} <folder>`);
    return save(name, buildConfigFromPreset(preset, preset.needsPath ? unquote(rest) : undefined), [], context);
  }
  if (!rest) return failure(`The server "${name}" needs a command or a URL`, `/mcp add ${name} command=npx args=-y,<package>`);
  const parsed: ParseResult = parseKeyValuePairs(others.map(({ value }) => value));
  return parsed.ok ? save(name, parsed.config, parsed.warnings, context) : failure(parsed.errors.join('. '), `/mcp add ${name} command=npx args=-y,<package>`);
}

async function save(name: string, config: MCPServerConfig, warnings: string[], context: CommandContext): Promise<CommandResult> {
  await serversOf(context).addServerConfig(name, config);
  return report([
    `Added ${name}. Connect it now with \`/mcp start ${name}\`${config.autoStart ? ', or at the next launch' : ''}.`, ...warnings.map(warning => `- ${warning}`),
  ].join('\n'));
}

/** Everything in it that is right is added, and the rest is explained. */
async function importServers(text: string, context: CommandContext, fallbackName?: string): Promise<CommandResult> {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    return failure(`That is not valid JSON: ${formatError(error)}`, `/mcp import ${EXAMPLE}`);
  }
  const { servers, errors, warnings } = parseImportPayload(payload, fallbackName);
  const added: string[] = [];
  for (const [name, config] of Object.entries(servers)) {
    try {
      await serversOf(context).addServerConfig(name, config);
      added.push(name);
    } catch (error) {
      (errors[name] ??= []).push(formatError(error));
    }
  }
  const refused = Object.entries(errors).filter(([name]) => !added.includes(name))
    .map(([name, reasons]) => `${name === '_' ? '' : `${name}: `}${reasons.join('. ')}`);
  if (!added.length) return failure(refused.join('\n') || 'There is no server in it');
  return report([
    `Added ${added.join(', ')}. Connect with \`/mcp start <name>\`.`,
    ...added.flatMap(name => (warnings[name] ?? []).map(warning => `- ${name}: ${warning}`)),
    ...(refused.length ? ['', 'Not added:', ...refused.map(reason => `- ${reason}`)] : []),
  ].join('\n'));
}

export const mcpCommand: CommandSpec = {
  name: 'mcp',
  description: 'See and manage MCP servers and their tools',
  category: 'MCP',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'mcp' }) }),
    action({ name: 'list', description: 'List the servers and their connections', run: list }),
    action({
      name: 'tools',
      description: 'List the tools of one server or of all',
      args: [{ ...NAME, optional: true }],
      run({ name }, context) {
        const servers = serversOf(context);
        if (name && !servers.getServerConfig(name)) return failure(`No MCP server "${name}". Use /mcp to see them.`);
        const names = name ? [name] : servers.getConfiguredServers();
        if (!names.length) return report('No MCP servers yet. Use `/mcp add` to add one.');
        return report(names.map(server => {
          if (servers.getServerStatus(server).status !== MCPServerStatus.CONNECTED) return `**${server}** is not connected. Use \`/mcp start ${server}\`.`;
          const tools = servers.getDiscoveredTools(server);
          return [`**${server}** (${plural(tools.length, 'tool')})`, '', ...tools.map(tool => `- ${tool.name}: ${tool.description}`)].join('\n');
        }).join('\n\n'));
      },
    }),
    action({
      name: 'add',
      description: 'Add a server from a URL, a preset, key=value pairs or JSON',
      args: [{ name: 'server', optional: true, rest: true, complete: 'mcp-preset' }],
      run: ({ server }, context) => server ? add(server, context) : open({ kind: 'mcp', add: true }),
    }),
    action({
      name: 'import',
      description: 'Add servers from JSON',
      args: [{ name: 'json', rest: true }],
      run: ({ json }, context) => importServers(json, context),
    }),
    action({ name: 'start', description: 'Connect to a server', args: [NAME], run: ({ name }, context) => act('start', name, context) }),
    action({ name: 'stop', description: 'Disconnect from a server', args: [NAME], run: ({ name }, context) => act('stop', name, context) }),
    action({ name: 'restart', description: 'Connect to a server again', args: [NAME], run: ({ name }, context) => act('restart', name, context) }),
    action({ name: 'remove', description: 'Remove a server', args: [NAME], run: ({ name }, context) => act('remove', name, context) }),
  ],
};
