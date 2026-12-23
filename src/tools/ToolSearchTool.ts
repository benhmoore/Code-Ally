/**
 * ToolSearchTool - Activate deferred tool definitions
 *
 * On a small context window most tool schemas are advertised by name rather
 * than transmitted in full. This tool turns an advertised name into a loaded,
 * callable definition: it marks matches active so subsequent requests include
 * their native schemas, without duplicating those schemas in conversation text.
 */

import { plural } from '../utils/format.js';
import { BaseTool } from './BaseTool.js';
import { ToolExecutionContext, ToolResult, FunctionDefinition, ErrorType } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';

const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_CEILING = 15;

/** `createIssue`, `create-issue` and `create_issue` are the same words. */
const wordsOf = (text: string): string[] =>
  text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Whole words, or one that begins the other, as in "task" and "tasks". Letters inside a word say nothing: "a" is in most names. */
const isSameWord = (one: string, other: string): boolean =>
  one === other || (Math.min(one.length, other.length) >= 3 && (one.startsWith(other) || other.startsWith(one)));

export class ToolSearchTool extends BaseTool {
  readonly name = 'tool-search';
  readonly description =
    'Activate a tool that is available but not currently loaded. '
    + 'Use "select:name" for an exact tool, or keywords to find one. After loading, call the tool normally.';
  readonly capabilities = [] as const;
  readonly isExploratoryTool = true;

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
            query: {
              type: 'string',
              description: 'Exact names as "select:name1,name2", or keywords to search for.',
            },
            max_results: {
              type: 'integer',
              description: `Maximum tools to load (default ${DEFAULT_MAX_RESULTS}).`,
            },
          },
          required: ['query'],
        },
      },
    };
  }

  validateArgs(args: Record<string, unknown>): { valid: boolean; error?: string; error_type?: ErrorType; suggestion?: string } | null {
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      return {
        valid: false,
        error: 'query must be a non-empty string',
        error_type: 'validation_error',
        suggestion: 'Example: tool-search(query="select:web-fetch") or tool-search(query="browser screenshot")',
      };
    }
    return null;
  }

  protected async executeImpl(
    args: Record<string, unknown>,
    _callId?: string,
    _isUserInitiated?: boolean,
    _isContextFile?: boolean,
    executionContext?: ToolExecutionContext,
  ): Promise<ToolResult> {
    const validation = this.validateArgs(args);
    if (validation) {
      return this.formatErrorResponse(validation.error!, validation.error_type, validation.suggestion);
    }

    const query = String(args.query).trim();
    const maxResults = Math.min(
      MAX_RESULTS_CEILING,
      Math.max(1, Number(args.max_results) || DEFAULT_MAX_RESULTS),
    );

    const registry = this.getExecutionRegistry(executionContext);
    const activations = registry.get('tool_activation_registry');
    const scope = this.getReadScopeId(executionContext);
    const all = activations?.getAvailable(scope);
    if (!all) {
      return this.formatErrorResponse('Discovery surface unavailable for this conversation', 'execution_error');
    }

    const matches = this.match(all, query, maxResults);
    if (matches.length === 0) {
      const names = all.map(d => d.function.name).sort().join(', ');
      return this.formatErrorResponse(
        `No tool matches "${query}".`,
        'validation_error',
        `Available tools: ${names}`,
      );
    }

    const activated = matches.map(definition => definition.function.name);
    activations!.activate(scope, activated);

    // The full definitions are transmitted natively on the next model request.
    // Repeating them in conversation content pays for every schema twice and
    // can make the activation result itself larger than the remaining context.
    const loaded = `Loaded ${plural(activated.length, 'tool')}: ${activated.join(', ')}`;

    return {
      success: true,
      error: '',
      content: `${loaded}. They are callable now.`,
      display_content: loaded,
      tools_loaded: activated,
    } as ToolResult;
  }

  /** `select:` selects exact names; otherwise rank by keyword overlap. */
  private match(all: readonly FunctionDefinition[], query: string, maxResults: number): FunctionDefinition[] {
    if (query.toLowerCase().startsWith('select:')) {
      const wanted = query
        .slice('select:'.length)
        .split(',')
        .map(name => name.trim().toLowerCase())
        .filter(Boolean);
      return all.filter(definition => wanted.includes(definition.function.name.toLowerCase())).slice(0, maxResults);
    }

    const names = query.toLowerCase().split(/\s+/);
    const terms = [...new Set(wordsOf(query))];
    return all
      .map(definition => {
        const { name, description = '' } = definition.function;
        const nameWords = wordsOf(name);
        const descriptionWords = wordsOf(description);
        let score = names.includes(name.toLowerCase()) ? 10 : 0;
        for (const term of terms) {
          if (nameWords.some(word => isSameWord(word, term))) score += 5;
          if (descriptionWords.some(word => isSameWord(word, term))) score += 1;
        }
        return { definition, score };
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults)
      .map(entry => entry.definition);
  }

  formatSubtext(args: Record<string, any>, result?: any): string | null {
    const loaded = result?.tools_loaded as string[] | undefined;
    if (loaded?.length) return `loaded ${loaded.join(', ')}`;
    return args.query ? `search "${args.query}"` : null;
  }
}
