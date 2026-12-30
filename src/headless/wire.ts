/**
 * Wire events for the headless JSON protocols.
 *
 * One JSON object per line on stdout. The mapping table below is the whole
 * schema: an activity event with no entry never reaches the wire.
 */

import { ActivityEventType, type ActivityEvent } from '../types/index.js';
import { matchesAnyToolGlob } from '../tools/toolNameAliases.js';
import { checkFinding, isModelOnlyToolOutput, resolveDisplayContent } from '../utils/toolResultContent.js';
import type { RunOutcome } from '../services/RunSupervisor.js';

export interface WireSystemInit {
  type: 'system';
  subtype: 'init';
  session_id: string;
  model: string;
  tools: string[];
  cwd: string;
}

export interface WireAssistant {
  type: 'assistant';
  session_id: string;
  message: { role: 'assistant'; content: Array<{ type: 'text'; text: string }> };
}

export interface WireToolUse {
  type: 'tool_use';
  session_id: string;
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface WireToolResult {
  type: 'tool_result';
  session_id: string;
  tool_use_id: string;
  is_error: boolean;
  content: string;
  return_code?: number | null;
  warning?: string;
  file_check?: ReturnType<typeof checkFinding>;
}

export type WireResultSubtype = 'success' | 'error_during_execution' | 'error';

export interface WireResult {
  type: 'result';
  subtype: WireResultSubtype;
  session_id: string;
  result: string;
  structured_output?: unknown;
  outcome: RunOutcome;
  duration_ms: number;
  num_turns: number;
  is_error: boolean;
}

export interface WireControlResponse {
  type: 'control_response';
  session_id: string;
  response: { subtype: 'success' | 'error'; request_id?: string; error?: string };
}

export type WireEvent =
  | WireSystemInit
  | WireAssistant
  | WireToolUse
  | WireToolResult
  | WireResult
  | WireControlResponse;

type WireMapper = (event: ActivityEvent, sessionId: string) => WireEvent | null;

/**
 * The single ActivityEventType to wire-event table.
 *
 * Group events carry `groupExecution` and describe a batch rather than a tool
 * call, so they are dropped: the wire reports the individual calls inside.
 */
const WIRE_EVENT_MAP: Partial<Record<ActivityEventType, WireMapper>> = {
  [ActivityEventType.ASSISTANT_MESSAGE_COMPLETE]: (event, sessionId) => {
    const content = String(event.data.content ?? '');
    if (!content) return null;
    return {
      type: 'assistant',
      session_id: sessionId,
      message: { role: 'assistant', content: [{ type: 'text', text: content }] },
    };
  },

  [ActivityEventType.TOOL_CALL_START]: (event, sessionId) => {
    if (event.data.groupExecution) return null;
    const name = event.data.toolName;
    if (typeof name !== 'string') return null;
    return {
      type: 'tool_use',
      session_id: sessionId,
      id: event.id,
      name,
      input: (event.data.arguments as Record<string, unknown>) ?? {},
    };
  },

  [ActivityEventType.TOOL_CALL_END]: (event, sessionId) => {
    if (event.data.groupExecution) return null;
    const success = event.data.success === true;
    const { toolName, result, output, error } = event.data;
    const hidden = typeof toolName === 'string' && isModelOnlyToolOutput(toolName);
    const text = hidden ? '' : result ? resolveDisplayContent(result) : String(output ?? '');
    const reason = error || result?.error;
    const finding = success && (toolName === 'write' || toolName === 'apply-patch')
      ? checkFinding(result?.file_check) : undefined;
    // A failed check can have both an exit status and actionable diagnostics.
    return {
      type: 'tool_result',
      session_id: sessionId,
      tool_use_id: event.id,
      is_error: !success,
      ...(toolName === 'bash' && result?.return_code !== undefined && { return_code: result.return_code }),
      ...(toolName === 'bash' && typeof result?.warning === 'string' && { warning: result.warning }),
      ...(finding && { file_check: finding }),
      content: reason && !text.includes(reason) ? [reason, text].filter(Boolean).join('\n') : text,
    };
  },
};

/**
 * Tool names the init event advertises.
 *
 * A run authorization policy withholds the disallowed tools from the model, so
 * listing them here would promise the consumer a call the run refuses.
 */
export function advertisedToolNames(
  names: readonly string[],
  disallowed: readonly string[],
): string[] {
  if (disallowed.length === 0) return [...names];
  return names.filter(name => !matchesAnyToolGlob(name, disallowed));
}

/** Map one activity event to its wire event, or null when it is not on the wire. */
export function mapActivityEvent(event: ActivityEvent, sessionId: string): WireEvent | null {
  return WIRE_EVENT_MAP[event.type]?.(event, sessionId) ?? null;
}

/** Result subtype for a finished turn. */
export function resultSubtype(outcome: RunOutcome, interrupted: boolean): WireResultSubtype {
  if (interrupted) return 'error_during_execution';
  return outcome.kind === 'completed' ? 'success' : 'error';
}
