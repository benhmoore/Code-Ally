import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { MCPTool } from './MCPTool.js';
import type { MCPServerConfig } from './MCPConfig.js';
import type { MCPServerSecrets } from './MCPCredentialStore.js';
import { MCPServerStatus } from './types.js';
import { plural } from '../ui/theme/format.js';

export type ServerAction = 'start' | 'stop' | 'restart' | 'remove';

/** Only a run with a person at the keyboard may open a browser to sign in. */
function canSignIn(registry: Pick<ServiceRegistry, 'get'>): boolean {
  return registry.get('run_policy_manager')?.isPermissionPromptAvailable() ?? false;
}

/** Connect a new server, save it to the profile and return the names of its tools. */
export async function addAndConnectServer(
  registry: Pick<ServiceRegistry, 'get'>,
  name: string,
  config: MCPServerConfig,
  secrets?: MCPServerSecrets,
  signal?: AbortSignal
): Promise<string[]> {
  const manager = registry.get('mcp_server_manager');
  if (!manager) throw new Error('MCP servers are unavailable');
  const discovered = await manager.connectNewServer(name, config, secrets, {
    interactive: canSignIn(registry),
    signal,
  });
  const tools = registry.get('tool_manager');
  for (const tool of discovered) tools?.registerTool(tool);
  return discovered.map(tool => tool.name);
}

/** By their owner, because a dropped connection forgets which tools it had. */
export function unregisterServerTools(registry: Pick<ServiceRegistry, 'get'>, name: string): void {
  const tools = registry.get('tool_manager');
  for (const tool of tools?.getAllTools() ?? []) {
    if (tool instanceof MCPTool && tool.serverName === name) tools?.unregisterTool(tool.name);
  }
}

export async function runServerAction(registry: ServiceRegistry, action: ServerAction, name: string): Promise<string> {
  const manager = registry.get('mcp_server_manager');
  if (!manager) throw new Error('MCP servers are unavailable');
  const tools = registry.get('tool_manager');
  const { status } = manager.getServerStatus(name);
  if (status === MCPServerStatus.CONNECTING) {
    if (action !== 'stop') throw new Error(`Already connecting to ${name}`);
    manager.cancelConnect(name);
    return `Canceled the connection to ${name}`;
  }

  if (action === 'remove') await manager.removeServerConfig(name);

  if (action !== 'start' || status === MCPServerStatus.ERROR) unregisterServerTools(registry, name);
  if (action === 'remove') return `Removed ${name}`;
  if (action === 'stop' || (action === 'restart' && status !== MCPServerStatus.DISCONNECTED)) {
    await manager.stopServer(name);
    if (action === 'stop') return `Disconnected from ${name}`;
  }
  const discovered = await manager.startServer(name, { interactive: canSignIn(registry) });
  for (const tool of discovered) tools?.registerTool(tool);
  const verb = action === 'restart' ? 'Restarted' : 'Connected to';
  return `${verb} ${name}, which has ${plural(discovered.length, 'tool')}`;
}
