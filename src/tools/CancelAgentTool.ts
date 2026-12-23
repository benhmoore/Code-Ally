/**
 * CancelAgentTool - Cancel a backgrounded agent run
 *
 * Cancels delegated agents. Signals the
 * sub-agent to stop (graceful cancel via InterruptionManager + tool abort
 * signal); the detached run unwinds and releases its pooled agent itself.
 *
 * Mirrors KillShellTool, the equivalent for backgrounded shell processes.
 */

import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { ToolResult, FunctionDefinition } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { formatDuration } from '../ui/utils/timeUtils.js';

export class CancelAgentTool extends BaseTool {
  readonly name = 'cancel-agent';
  readonly description = 'Cancel a delegated agent task';
  readonly capabilities = [ToolCapability.ProcessControl] as const;
  readonly hideOutput = false;

  override controlsOwnWork(args: Record<string, any>, agentId: string): boolean {
    const owner = ServiceRegistry.getInstance().get('background_agent_manager')?.findTask(args.agent_id)?.ownerId;
    return owner === agentId;
  }

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            agent_id: {
              type: 'string',
              description: 'Task ID returned by agent, e.g. "agent-1234567890-abc123"',
            },
          },
          required: ['agent_id'],
        },
      },
    };
  }

  protected async executeImpl(args: any): Promise<ToolResult> {
    this.captureParams(args);

    const agentId = args.agent_id as string;
    if (!agentId) {
      return this.formatErrorResponse(
        'agent_id parameter is required',
        'validation_error',
        'Example: cancel-agent(agent_id="agent-1234567890-abc123")'
      );
    }

    const registry = ServiceRegistry.getInstance();
    const manager = registry.get('background_agent_manager');
    if (!manager) {
      return this.formatErrorResponse(
        'BackgroundAgentManager not available',
        'system_error'
      );
    }

    const task = manager.findTask(agentId);
    if (!task) {
      return this.formatErrorResponse(
        `Background agent ${agentId} not found`,
        'user_error',
        `Running agents: ${manager.listTasks().filter(item => item.status === 'running').map(item => item.id).join(', ') || 'none'}. It may have already finished.`
      );
    }

    if (task.status !== 'running') {
      return this.formatErrorResponse(
        `Background agent ${agentId} already ${task.status}`,
        'user_error',
        'The agent has already finished; its result is delivered automatically.'
      );
    }

    const elapsed = formatDuration(Date.now() - task.startTime);
    manager.cancelTask(task.id);

    // The model keeps the agent id (to correlate with its earlier delegation);
    // the user sees the agent type instead of the internal id.
    return this.formatSuccessResponse({
      content: `Cancelled background agent ${agentId} (${task.agentType})`,
      display_content: `Cancelled background agent (${task.agentType})`,
      agent_id: agentId,
      agent_type: task.agentType,
      elapsed,
    });
  }

  /**
   * Format subtext for display in UI
   */
  formatSubtext(args: Record<string, any>): string | null {
    const agentId = args.agent_id as string;
    if (!agentId) return null;
    // Shorten id for display (show first 8 chars after "agent-")
    return agentId.startsWith('agent-') ? agentId.substring(6, 14) : agentId;
  }

  getSubtextParameters(): string[] {
    return ['agent_id'];
  }
}
