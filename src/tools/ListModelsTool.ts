import { BaseTool } from './BaseTool.js';
import { settings } from '../config/modelConnections.js';
import { catalogModels, discover, matchModels, type CatalogModel } from '../services/modelCatalog.js';
import type { FunctionDefinition, ToolResult } from '../types/index.js';
import { joined } from '../utils/format.js';

const MAX_MODELS = 60;
const FALLBACK_OUTPUT_TOKENS = 2048;

/** Lets the model see which models it can delegate to. Never returns endpoints or credentials. */
export class ListModelsTool extends BaseTool {
  readonly name = 'list-models';
  readonly description =
    'List the models available for delegation on the saved connections. Use to check whether a model is available or to find its exact ID for agent, instead of searching configuration files.';
  /** Contacts only connections the user configured, never a model-supplied endpoint. */
  readonly capabilities = [] as const;
  /** Delegates cannot delegate, so they have no use for the list. */
  readonly mainAgentOnly = true;

  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Full or partial model name, e.g. "qwen". Returns the closest matches. Omit to list all.' },
          },
          required: [],
        },
      },
    };
  }

  protected async executeImpl(args: { query?: unknown }): Promise<ToolResult> {
    this.captureParams(args);
    if (args.query !== undefined && typeof args.query !== 'string')
      return this.formatErrorResponse('query must be a string', 'validation_error');
    const config = this.getExecutionRegistry().get('config_manager')?.getConfig();
    if (!config) return this.formatErrorResponse('Configuration is unavailable.', 'system_error');

    const signal = this.currentAbortSignal;
    const reports = await discover(config, signal);
    signal?.throwIfAborted();

    const all = catalogModels(reports);
    const query = args.query?.trim();
    const matches = query ? matchModels(all, query) : all;
    const { primary } = settings(config);
    const connections = reports.map(({ entry, models, supported, error }) => ({
      name: entry.name,
      provider: entry.provider,
      ...(entry.name === primary ? { primary: true } : {}),
      ...(error ? { error } : supported ? { model_count: models.length } : { note: 'Does not list models; accepts an exact ID.' }),
    }));

    const budget = this.getOutputTokenAllowance(FALLBACK_OUTPUT_TOKENS);
    for (let count = Math.min(matches.length, MAX_MODELS); ; count = Math.floor(count / 2)) {
      const shown = matches.slice(0, count);
      const result = this.formatSuccessResponse({
        current_model: config.model,
        connections,
        models: shown.map(describe),
        ...(count < matches.length ? { omitted: matches.length - count, hint: 'Narrow the list with query.' } : {}),
        display_content: shown.map(({ model, connection }) => joined(model, connection)).join('\n') || 'No matching models',
      });
      const admitted = this.admitCompleteResult(result, budget);
      if (admitted) return admitted;
      if (count === 0) return result;
    }
  }

  formatSubtext(args: Record<string, unknown>): string | null {
    return typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null;
  }

  getSubtextParameters(): string[] {
    return ['query'];
  }
}

function describe({ model, connection, info }: CatalogModel) {
  const { capabilities, contextWindow } = info;
  return {
    model,
    connection,
    ...(contextWindow ? { context_window: contextWindow } : {}),
    // Delegation needs tools, so only the disqualifying answer is worth its tokens.
    ...(capabilities?.tools === 'unsupported' ? { can_delegate: false } : {}),
    ...(capabilities?.images === 'supported' ? { images: true } : {}),
  };
}
