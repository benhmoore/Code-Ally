import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { MCPTool } from './MCPTool.js';
import { MCPServerStatus } from './types.js';

export type ServerAction = 'start' | 'stop' | 'restart' | 'remove';

export async function runServerAction(registry: ServiceRegistry, action: ServerAction, name: string): Promise<string> {
  const manager = registry.get('mcp_server_manager');
  if (!manager) throw new Error('MCP server management not available');
  const tools = registry.get('tool_manager');
  const { status } = manager.getServerStatus(name);
  if (status === MCPServerStatus.CONNECTING) throw new Error(`Already connecting to '${name}'`);

  if (action === 'remove') await manager.removeServerConfig(name);

  // A dropped transport clears discovery but can leave lazy wrappers registered.
  // Match their actual owner, including plugin servers and overlapping names.
  if (action !== 'start' || status === MCPServerStatus.ERROR) {
    for (const tool of tools?.getAllTools() ?? []) {
      if (tool instanceof MCPTool && tool.serverName === name) tools?.unregisterTool(tool.name);
    }
  }
  if (action === 'remove') return `Removed MCP server '${name}'`;
  if (action === 'stop' || (action === 'restart' && status !== MCPServerStatus.DISCONNECTED)) {
    await manager.stopServer(name);
    if (action === 'stop') return `Disconnected from '${name}'`;
  }
  const discovered = await manager.startServer(name);
  for (const tool of discovered) tools?.registerTool(tool);
  const verb = action === 'restart' ? 'Restarted' : 'Connected to';
  return `${verb} '${name}' — ${discovered.length} tool${discovered.length === 1 ? '' : 's'} discovered`;
}
