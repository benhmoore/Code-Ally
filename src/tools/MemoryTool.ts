/**
 * MemoryTool - Autonomous long-term memory for the agent
 *
 * Lets Ally persist and recall durable facts about a project without user
 * intervention. Writes are silent (no confirmation) because memory lives
 * privately under ~/.ally, never in the working tree. The tool owns the
 * frontmatter contract and keeps MEMORY.md in sync via MemoryService, so the
 * model never has to maintain an index by hand.
 */

import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { ToolResult, FunctionDefinition, ToolExecutionContext } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import {
  MemoryService,
  MemoryType,
  MEMORY_TYPES,
  MemoryValidationError,
  MemoryRecord,
  savedOn,
} from '../services/MemoryService.js';

const ACTIONS = ['save', 'forget', 'recall'] as const;
type MemoryAction = (typeof ACTIONS)[number];

const isFilled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const TYPE_MEANINGS = 'user: who they are. feedback: how they want work done. project: constraints and decisions. reference: where to find something.';

export class MemoryTool extends BaseTool {
  readonly name = 'memory';
  readonly description =
    'Keep facts for later sessions. save stores one, replacing the memory with that name. forget deletes one. recall reads one by name, finds some by query, or lists all when given neither.';
  readonly capabilities = [ToolCapability.AppStateWrite] as const;
  // Only the main assistant curates long-term memory; sub-agents never see this tool.
  readonly mainAgentOnly = true;

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  validateArgs(args: Record<string, unknown>): { valid: boolean; error?: string; error_type?: string; suggestion?: string } | null {
    const invalid = (error: string, suggestion: string) => ({ valid: false, error, error_type: 'validation_error', suggestion });

    if (!ACTIONS.includes(args.action as MemoryAction)) {
      return invalid(
        `Invalid or missing action. Expected one of: ${ACTIONS.join(', ')}.`,
        'Example: action="save", name="package-manager", description="...", type="project", body="..."',
      );
    }

    if (args.action === 'save') {
      const missing = ['name', 'description', 'type', 'body'].filter(field => !isFilled(args[field]));
      if (missing.length > 0) {
        return invalid(
          `Memory save requires non-empty: ${missing.join(', ')}.`,
          'Provide name (kebab-case), description (one line), type, and body.',
        );
      }
      if (!MEMORY_TYPES.includes(args.type as MemoryType)) {
        return invalid(`Invalid type "${String(args.type)}". Expected one of: ${MEMORY_TYPES.join(', ')}.`, TYPE_MEANINGS);
      }
    }

    if (args.action === 'forget' && !isFilled(args.name)) {
      return invalid('Memory forget requires a name.', 'Pass the name of the memory to forget. action="recall" alone lists them.');
    }

    return null;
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
            action: { type: 'string', enum: [...ACTIONS] },
            name: { type: 'string', description: 'Kebab-case topic, such as package-manager.' },
            description: { type: 'string', description: 'save: the fact in one line. Later sessions always see this line.' },
            type: { type: 'string', enum: [...MEMORY_TYPES], description: `save: ${TYPE_MEANINGS}` },
            body: { type: 'string', description: 'save: the whole fact and why it holds.' },
            query: { type: 'string', description: 'recall: words to look for.' },
          },
          required: ['action'],
        },
      },
    };
  }

  protected async executeImpl(
    args: any,
    _toolCallId?: string,
    _isUserInitiated?: boolean,
    _isContextFile?: boolean,
    executionContext?: ToolExecutionContext,
  ): Promise<ToolResult> {
    this.captureParams(args);

    const memoryService = this.getExecutionRegistry(executionContext).get('memory_service');
    if (!memoryService) {
      return this.formatErrorResponse(
        'Memory service is not available.',
        'system_error',
        'Memory persistence is disabled in this environment.',
      );
    }

    try {
      switch (args.action as MemoryAction) {
        case 'save':
          return await this.save(memoryService, args);
        case 'forget':
          return await this.forget(memoryService, args.name);
        case 'recall':
          return isFilled(args.name) || isFilled(args.query)
            ? await this.recall(memoryService, args)
            : await this.listAll(memoryService);
        default:
          return this.formatErrorResponse(`Unknown action "${args.action}".`, 'validation_error');
      }
    } catch (error) {
      if (error instanceof MemoryValidationError) {
        return this.formatErrorResponse(error.message, 'validation_error');
      }
      throw error;
    }
  }

  private async save(memoryService: MemoryService, args: any): Promise<ToolResult> {
    const { name, created } = await memoryService.save({
      name: args.name,
      description: args.description,
      type: args.type,
      body: args.body,
    });
    const related = created ? await memoryService.related(name) : [];
    const action = created ? 'saved' : 'updated';

    return this.formatSuccessResponse({
      action,
      name,
      content: [
        `Memory ${action}: ${name}`,
        ...(related.length > 0
          ? ['Still saved on the same topic:', ...related.map(indexLine), 'Forget each of these that is now wrong or says the same.']
          : []),
      ].join('\n'),
    });
  }

  private async forget(memoryService: MemoryService, name: string): Promise<ToolResult> {
    if (!await memoryService.delete(name)) {
      return this.formatErrorResponse(`No memory named "${name}".`, 'validation_error', 'action="recall" alone lists the existing memories.');
    }
    return this.formatSuccessResponse({ action: 'forgotten', name, content: `Memory forgotten: ${name}` });
  }

  private async recall(memoryService: MemoryService, { name, query }: { name?: string; query?: string }): Promise<ToolResult> {
    const records = await memoryService.recall({ name, query });
    const none = name ? `No memory named "${name}".` : 'No memories matched.';
    return this.formatSuccessResponse({
      action: 'recall',
      count: records.length,
      content: records.map(formatRecord).join('\n\n') || none,
    });
  }

  private async listAll(memoryService: MemoryService): Promise<ToolResult> {
    const records = await memoryService.list();
    return this.formatSuccessResponse({
      action: 'recall',
      count: records.length,
      content: records.map(indexLine).join('\n') || 'No memories yet.',
    });
  }

  /**
   * A single clean line for the UI (rendered as "Memory · <subtext>"). Fixed,
   * deterministic phrasing — deliberately ignores the model-supplied description
   * so the display stays terse instead of echoing prose.
   */
  formatSubtext(args: Record<string, any>): string | null {
    switch (args.action) {
      case 'save':
        return args.name ? `saved ${args.name}` : 'saved';
      case 'forget':
        return args.name ? `forgot ${args.name}` : 'forgot';
      case 'recall':
        return `recalled ${args.name || args.query || 'all'}`;
      default:
        return null;
    }
  }

  getSubtextParameters(): string[] {
    return ['description', 'action', 'name', 'query'];
  }
}

const indexLine = (record: MemoryRecord): string => `- ${record.name} (${record.type}): ${record.description}`;

/** A whole memory, with its date because "next month" in it counts from then. */
function formatRecord(record: MemoryRecord): string {
  return `## ${record.name} (${record.type}, saved ${savedOn(record)})\n${record.description}\n\n${record.body}`;
}
