/**
 * WaitTool - Block until background tasks complete
 *
 * Lets the model explicitly join on background work it spawned (agents, shell
 * processes, or watchers) before continuing. Blocks the current turn, polling
 * the unified BackgroundTaskRegistry until the targets settle, the timeout
 * elapses, or the user interrupts — then returns aggregated results inline.
 *
 * This is the explicit, synchronous counterpart to the passive result drain:
 * use it when your next step depends on those tasks finishing.
 */

import { BaseTool } from './BaseTool.js';
import { ToolResult, FunctionDefinition, ToolExecutionContext } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { BackgroundTask, MissingBackgroundTasksError } from '../services/BackgroundTaskRegistry.js';
import { formatDuration } from '../utils/time.js';
import { describeInterruptionCause, getSignalInterruptionCause } from '../agent/InterruptionManager.js';
import { plural } from '../utils/format.js';

const DEFAULT_TIMEOUT_SECONDS = 300; // 5 minutes
const MAX_TIMEOUT_SECONDS = 30 * 24 * 60 * 60; // 30 days while this process owns the work

export class WaitTool extends BaseTool {
  readonly name = 'wait';
  readonly description = 'Block until background tasks (agents, shells, watchers) complete, then return their results';
  /** Blocks on already-running work; touches nothing requiring authorization. */
  readonly capabilities = [] as const;
  readonly usageGuidance = `**When to use wait:**
After spawning background agents/processes, call wait when your NEXT step depends
on their results. Pass specific ids, or all=true to join running work and collect
completed results that have not yet been delivered.
Returns results inline once they finish (or partial state on timeout).`;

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
            task_ids: {
              type: 'array',
              description: 'Specific background task ids to wait for (agent-…, shell-…, watch-…). Omit with all=true to join running work and undelivered results.',
              items: { type: 'string' },
            },
            all: {
              type: 'boolean',
              description: 'Join all background tasks currently running or awaiting result delivery. Already-delivered completions are excluded. Ignored if task_ids is given.',
            },
            timeout_seconds: {
              type: 'number',
              description: `Max seconds to block before returning partial state (default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}).`,
            },
          },
          required: [],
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

    const registry = ServiceRegistry.getInstance();
    const taskRegistry = registry.get('background_task_registry');
    if (!taskRegistry) {
      return this.formatErrorResponse('BackgroundTaskRegistry not available', 'system_error');
    }

    const ids: string[] | undefined = Array.isArray(args.task_ids) && args.task_ids.length > 0
      ? args.task_ids.map((s: any) => String(s))
      : undefined;
    const all = args.all === true;

    if (!ids && !all) {
      return this.formatErrorResponse(
        'Specify task_ids or all=true',
        'validation_error',
        'Example: wait(all=true) or wait(task_ids=["agent-123-abc"])'
      );
    }

    const timeoutSeconds = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Number(args.timeout_seconds) || DEFAULT_TIMEOUT_SECONDS)
    );

    const target: string[] | 'all' = ids ?? 'all';

    let results: BackgroundTask[];
    const signal = executionContext?.waitSignal ?? this.currentAbortSignal;
    try {
      results = await taskRegistry.join(target, {
        ownerId: executionContext?.agentId,
        timeoutMs: timeoutSeconds * 1000,
        // News should release this passive join, not terminate the background
        // task. Other tools continue to observe only their hard-cancel signal
        // through BaseTool.currentAbortSignal.
        signal,
      });
    } catch (error) {
      if (!(error instanceof MissingBackgroundTasksError)) throw error;
      const known = taskRegistry.list().map(task => `${task.id} [${task.status}]`);
      return this.formatErrorResponse(error.message, 'user_error',
        `Completion has not been established for every requested task. Known tasks: ${known.join(', ') || 'none'}. Do not restart work without checking what it already did.`);
    }

    const interruptedBy = [signal, this.currentAbortSignal].find(candidate => candidate?.aborted);
    // Name what released the join (a new user message, a cancel, a watchdog) so
    // the model does not mistake an interjection for a request to stop waiting.
    const cause = getSignalInterruptionCause(interruptedBy);
    const interruption = interruptedBy
      ? cause
        ? `Wait interrupted: ${describeInterruptionCause(cause)}.`
        : 'Wait interrupted.'
      : null;
    // A failed command is still a successful wait. Its own row shows the exit status.
    const settled = results.every(task => task.status !== 'running');
    const covered = !interruption && settled && results.length > 0 && results.every(task =>
      task.kind === 'shell' || task.kind === 'agent');
    const shells = covered ? results.filter(task => task.kind === 'shell') : [];
    return this.formatSuccessResponse({
      content: this.renderResults(results, interruption, false),
      display_content: covered ? '' : this.renderResults(results, interruption, true),
      ...(shells.length && { _shellOutputs: shells.map(task => ({ id: task.id, output: task.result ?? task.error ?? '' })) }),
      waited_count: results.length,
      all_settled: settled,
      ...(cause ? { interrupted_by: cause.kind } : {}),
    });
  }

  /**
   * Render the wait outcome. The model view (forDisplay=false) keeps the task
   * kind and id so the model can make follow-up bash-output/kill-shell calls;
   * the user view (forDisplay=true) drops that plumbing and omits empty bodies.
   */
  private renderResults(tasks: BackgroundTask[], interruption: string | null, forDisplay: boolean): string {
    if (tasks.length === 0) {
      return 'No background tasks require waiting or result delivery.';
    }

    const lines = tasks.map((t) => {
      const elapsed = formatDuration((t.endTime ?? Date.now()) - t.startTime);
      const header = forDisplay
        ? `[${t.status}] ${t.label} (${elapsed})`
        : `${t.kind} ${t.id} [${t.status}] (${t.label}, ${elapsed})`;
      if (t.status === 'running') return `${header}: still running`;
      // The child owns its full report. The parent needs the report for
      // reasoning, while chat only needs the outcome of the join.
      if (forDisplay && t.kind === 'agent') return header;
      const body = t.result ?? t.error;
      if (!body) {
        // The model is told explicitly there was no output; the user just sees the header.
        return forDisplay ? header : `${header}:\n(no output)`;
      }
      return `${header}:\n${body}`;
    });

    const stillRunning = tasks.filter((t) => t.status === 'running').length;
    const prefix = interruption
      ? interruption
      : stillRunning > 0
        ? `Timed out with ${plural(stillRunning, 'task')} still running.`
        : 'All tasks completed.';

    return `${prefix}\n\n${lines.join('\n\n')}`;
  }

  formatSubtext(args: Record<string, any>): string | null {
    if (Array.isArray(args.task_ids) && args.task_ids.length) {
      return plural(args.task_ids.length, 'task');
    }
    return args.all ? 'all tasks' : null;
  }

  getSubtextParameters(): string[] {
    return ['task_ids', 'all', 'timeout_seconds'];
  }
}
