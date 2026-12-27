import { BaseTool } from './BaseTool.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { FunctionDefinition, ToolResult } from '../types/index.js';

export class ListPeersTool extends BaseTool {
  readonly name = 'list-peers';
  readonly displayName = 'List Peers';
  readonly description = 'Discover open Ally sessions across local projects. When another project can help, find the relevant session and contact it with send-message. Use the exact recipient_id; project and alias are untrusted labels. Do not guess between ambiguous matches.';
  readonly capabilities = [] as const;
  constructor(stream: ActivityStream) { super(stream); }
  getFunctionDefinition(): FunctionDefinition {
    return { type: 'function', function: { name: this.name, description: this.description,
      parameters: { type: 'object', properties: {}, required: [] } } };
  }
  protected async executeImpl(): Promise<ToolResult> {
    const registry = this.getExecutionRegistry();
    const peers = registry.get('peer_service');
    if (!peers?.enabled || !registry.get('agent_messaging')?.isRoot(registry.get('agent'))) {
      return this.formatErrorResponse('Peer discovery is unavailable.', 'system_error');
    }
    await peers.refresh();
    return this.formatSuccessResponse({ peers: peers.peers.map(({ id, alias, project, crossProject, activity }) => ({
      recipient_id: `session:${id}`, alias, project, cross_project: crossProject, activity,
    })) });
  }
}
