import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { disallowedPattern } from '../security/disallowedCommands.js';
import type { TerminalInputTarget } from '../security/ToolPermissionMetadata.js';
import { KEY_HELP } from '../services/terminalKeys.js';
import type { TerminalFrame, TerminalSessions } from '../services/TerminalSessions.js';
import type { FunctionDefinition, ToolResult } from '../types/index.js';
import { formatError } from '../utils/errorUtils.js';
import { redactSensitiveText } from '../utils/redaction.js';
import { plural, joined } from '../utils/format.js';

const ACTIONS = ['start', 'send', 'screen', 'resize', 'stop'] as const;
type Action = typeof ACTIONS[number];

const DEFAULT_SIZE = { columns: 100, rows: 30 };
const DEFAULT_WAIT_SECONDS = 5;
const MAX_WAIT_SECONDS = 120;
const MAX_FRAMES_SHOWN = 12;
const FALLBACK_OUTPUT_TOKENS = 8000;
/** Enough of the screen for a permission reviewer to see what the input answers. */
const MAX_REVIEWED_SCREEN = 6000;

interface TerminalArgs {
  action: Action;
  command?: string;
  working_dir?: string;
  terminal_id?: string;
  text?: string;
  keys?: string[];
  columns?: number;
  rows?: number;
  wait_for?: string;
  timeout?: number;
  record?: boolean;
  history_lines?: number;
}

export class TerminalTool extends BaseTool {
  readonly name = 'terminal';
  readonly description =
    'Run a full-screen or interactive program in a real terminal, type into it and read its screen as text. Use it to test terminal apps and to answer prompts. Use bash for everything else.';
  readonly capabilities = [ToolCapability.ShellExec] as const;

  /** Looking at, resizing or stopping a program this tool started runs nothing new. */
  override capabilitiesFor(args: Record<string, unknown>) {
    return ['screen', 'resize', 'stop'].includes(String(args.action)) ? [] : this.capabilities;
  }

  /** Typing into a shell runs commands, so input is judged like one. */
  override getShellCommand(args: Record<string, unknown>): string | null {
    if (args.action === 'start') return typeof args.command === 'string' ? args.command : null;
    if (args.action !== 'send') return null;
    const keys = Array.isArray(args.keys) ? args.keys.join(' ') : '';
    return (typeof args.text === 'string' ? args.text : '') || keys || null;
  }

  /** What would receive this input, or undefined when nothing known would. */
  inputTarget(args: Record<string, unknown>, agentId?: string): TerminalInputTarget | undefined {
    if (args.action !== 'send' || typeof args.terminal_id !== 'string') return undefined;
    const session = this.getExecutionRegistry().get('terminal_sessions')?.inspect(args.terminal_id);
    return session && {
      running: session.running,
      owned: agentId !== undefined && session.ownerId === agentId,
      command: session.command,
      screen: redactSensitiveText(session.screen).slice(-MAX_REVIEWED_SCREEN),
    };
  }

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
            action: {
              type: 'string',
              enum: [...ACTIONS],
              description: 'start runs command. send types text, then presses keys. screen reads without typing. Each returns the screen once it stops changing. stop ends the program.',
            },
            command: { type: 'string', description: 'For start: the Bash command to run.' },
            working_dir: { type: 'string', format: 'local-path', description: 'For start: working directory (default: current).' },
            terminal_id: { type: 'string', description: 'ID returned by start. Required for every other action.' },
            text: { type: 'string', description: 'For send: text to type exactly. It does not press Enter.' },
            keys: { type: 'array', items: { type: 'string' }, description: `For send: keys pressed in order after text. ${KEY_HELP}.` },
            columns: { type: 'integer', description: `For start or resize: width (default ${DEFAULT_SIZE.columns}).` },
            rows: { type: 'integer', description: `For start or resize: height (default ${DEFAULT_SIZE.rows}).` },
            wait_for: { type: 'string', description: 'Return when the screen shows this text, instead of when it stops changing.' },
            timeout: { type: 'number', description: `Longest wait in seconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}). The program keeps running afterwards.` },
            record: { type: 'boolean', description: 'Also return each different screen drawn while waiting, to check animation, flicker and redraws.' },
            history_lines: { type: 'integer', description: 'Also return up to this many lines that scrolled off the top.' },
          },
          required: ['action'],
        },
      },
    };
  }

  override validateArgs(args: Record<string, unknown>) {
    const problem = findProblem(args as unknown as TerminalArgs);
    return problem ? { valid: false, error: problem, error_type: 'validation_error' } : null;
  }

  protected async executeImpl(args: TerminalArgs): Promise<ToolResult> {
    this.captureParams(args);
    const problem = findProblem(args);
    if (problem) return this.formatErrorResponse(problem, 'validation_error');
    const registry = this.getExecutionRegistry();
    const terminals = registry.get('terminal_sessions');
    if (!terminals) return this.formatErrorResponse('Terminals are not available in this run.', 'system_error');
    const input = this.getShellCommand(args as unknown as Record<string, unknown>);
    const disallowed = input && disallowedPattern(input);
    if (disallowed) return this.formatErrorResponse(`Command contains disallowed pattern: ${disallowed}`, 'security_error');

    const signal = this.currentAbortSignal;
    try {
      if (args.action === 'stop') {
        await terminals.stop(args.terminal_id!);
        return this.formatSuccessResponse({ content: 'Stopped.', terminal_id: args.terminal_id });
      }
      let id = args.terminal_id!;
      if (args.action === 'start') {
        id = await terminals.start({
          command: args.command!,
          directory: args.working_dir ?? process.cwd(),
          columns: args.columns ?? DEFAULT_SIZE.columns,
          rows: args.rows ?? DEFAULT_SIZE.rows,
          ownerId: this.currentExecutionContext?.agentId ?? this.getExecutionRegistry().get('agent')?.getInstanceId(),
        });
      }
      if (args.record) terminals.startRecording(id);
      if (args.action === 'send') terminals.send(id, args.text, args.keys ?? []);
      if (args.action === 'resize') {
        const { columns, rows } = terminals.describe(id);
        terminals.resize(id, args.columns ?? columns, args.rows ?? rows);
      }
      const outcome = await terminals.settle(id, {
        timeoutMs: (args.timeout ?? DEFAULT_WAIT_SECONDS) * 1000, text: args.wait_for, signal,
      });
      return this.report(terminals, id, args, outcome);
    } catch (error) {
      if (signal?.aborted) throw error;
      return this.formatErrorResponse(formatError(error), 'execution_error');
    }
  }

  private report(terminals: TerminalSessions, id: string, args: TerminalArgs, outcome: 'ready' | 'exited' | 'timeout'): ToolResult {
    const { columns, rows, exit } = terminals.describe(id);
    const { text, cursor, history } = terminals.screen(id);
    const recording = args.record ? terminals.stopRecording(id) : undefined;
    const status = [
      exit ? `exited with ${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`}` : 'running',
      ...(outcome === 'timeout' ? [args.wait_for ? 'the expected text did not appear in time' : 'still changing when the wait ended'] : []),
      ...(outcome === 'exited' && args.wait_for ? ['the expected text did not appear'] : []),
    ].join('; ');

    const budget = this.getOutputTokenAllowance(FALLBACK_OUTPUT_TOKENS);
    let frameLimit = MAX_FRAMES_SHOWN;
    let historyLimit = Math.max(0, args.history_lines ?? 0);
    for (;;) {
      const lines = historyLimit ? history.slice(-historyLimit) : [];
      const result = this.formatSuccessResponse({
        content: [
          ...(lines.length ? [`Scrolled off the top (last ${lines.length} of ${history.length} lines):`, ...lines, ''] : []),
          ...(recording ? [renderFrames(recording.frames, recording.dropped, frameLimit), ''] : []),
          `Screen (${columns}x${rows}, cursor ${cursor.visible ? `at row ${cursor.row}, column ${cursor.column}` : 'hidden'}):`,
          text || '(blank)',
        ].join('\n'),
        terminal_id: id,
        status,
      });
      const admitted = this.admitCompleteResult(result, budget);
      if (admitted) return admitted;
      if (!frameLimit && !historyLimit) return result;
      frameLimit = recording ? Math.floor(frameLimit / 2) : 0;
      historyLimit = Math.floor(historyLimit / 2);
    }
  }

  formatSubtext(args: Record<string, unknown>): string | null {
    const id = typeof args.terminal_id === 'string' ? args.terminal_id : '';
    const target = args.action === 'start' ? args.command : this.getExecutionRegistry().get('terminal_sessions')?.commandOf(id);
    const input = args.action === 'send'
      ? [typeof args.text === 'string' ? JSON.stringify(args.text) : '', ...(Array.isArray(args.keys) ? args.keys : [])].filter(Boolean).join(' ')
      : args.action === 'start' ? '' : String(args.action ?? '');
    return joined(input, typeof target === 'string' && target) || null;
  }

  getSubtextParameters(): string[] {
    return ['action', 'command', 'terminal_id', 'text', 'keys'];
  }
}

function findProblem(args: TerminalArgs): string | undefined {
  const { action } = args;
  if (!ACTIONS.includes(action)) return `action must be one of: ${ACTIONS.join(', ')}`;
  if (action === 'start') {
    if (typeof args.command !== 'string' || !args.command.trim()) return 'start needs command';
    if (args.terminal_id !== undefined) return 'start creates its own terminal_id';
  } else if (typeof args.terminal_id !== 'string' || !args.terminal_id) {
    return `${action} needs terminal_id`;
  }
  if (action === 'send') {
    if (args.text !== undefined && typeof args.text !== 'string') return 'text must be a string';
    if (args.keys !== undefined && (!Array.isArray(args.keys) || !args.keys.every(key => typeof key === 'string' && key)))
      return 'keys must be a list of key names';
    if (!args.text && !args.keys?.length) return 'send needs text or keys';
  } else if (args.text !== undefined || args.keys !== undefined) {
    return 'text and keys are only for send';
  }
  for (const [name, value, max] of [['columns', args.columns, 500], ['rows', args.rows, 200]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 2 || value > max)) return `${name} must be between 2 and ${max}`;
  }
  if (action === 'resize' && args.columns === undefined && args.rows === undefined) return 'resize needs columns or rows';
  if (args.timeout !== undefined && !(args.timeout > 0 && args.timeout <= MAX_WAIT_SECONDS))
    return `timeout must be more than 0 and at most ${MAX_WAIT_SECONDS} seconds`;
  return undefined;
}

/** Keeps the first and last screens and spreads the rest evenly between them. */
function renderFrames(frames: readonly TerminalFrame[], dropped: number, limit: number): string {
  const total = frames.length + dropped;
  const count = Math.min(limit, frames.length);
  const chosen = count < 2 ? frames.slice(0, count)
    : Array.from({ length: count }, (_, index) => frames[Math.round(index * (frames.length - 1) / (count - 1))]!);
  return [
    `${plural(total, 'different screen')} recorded${chosen.length < total ? `, ${chosen.length} shown` : ''}:`,
    ...chosen.map(frame => `[${frame.at} ms]\n${frame.text || '(blank)'}`),
  ].join('\n');
}
