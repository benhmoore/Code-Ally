import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import type { FunctionDefinition, ToolResult } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';

/** Ends a run that cannot go on without a person. */
export class BlockObjectiveTool extends BaseTool {
  readonly name = 'block-objective';
  readonly description =
    'Stop this run as blocked, only when no safe automatic alternative remains or configuration/authentication is permanently invalid.';
  readonly capabilities = [ToolCapability.AppStateWrite] as const;
  readonly mainAgentOnly = true;
  readonly visibleInChat = false;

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
            reason: { type: 'string', description: 'Concrete blocker and attempted safe alternatives.' },
          },
          required: ['reason'],
        },
      },
    };
  }

  protected async executeImpl(args: { reason: string }): Promise<ToolResult> {
    const supervisor = ServiceRegistry.getInstance().get('run_supervisor');
    if (!supervisor) return this.formatErrorResponse('RunSupervisor is unavailable', 'system_error');
    supervisor.block(args.reason);
    return this.formatSuccessResponse({ content: 'Objective marked as blocked.', reason: args.reason });
  }
}
