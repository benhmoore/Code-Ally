/**
 * What a tool message says happened, read from its recorded metadata.
 *
 * The message text is written for the model and is not a data format: command
 * output can itself look like a result.
 */
import type { Message } from '../types/index.js';

export interface ToolOutcome {
  failed: boolean;
  /** The call is known to have succeeded, not merely not known to have failed. */
  succeeded: boolean;
  /** Result text without the call ID line, error tag or system reminders. */
  payload: string;
  error: string;
  errorType?: string;
  /** Output beyond the error message itself. */
  output: string;
}

/** Whitespace inside evidence is kept: quoted source depends on it. */
const text = (value: unknown): string => typeof value === 'string' && value.trim() ? value : '';

export function readToolOutcome(message: Message): ToolOutcome {
  const body = message.content.replace(/^\[Tool Call ID:[^\]]*\]\r?\n?/, '');
  // The wrapper counts only at the start. File contents may contain a literal tag.
  const wrapper = /^<error(?: type="([^"]*)")?[^>]*>/.exec(body);
  const payload = body
    .replace(/^<error[^>]*>\r?\n?/, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\r?\n?<\/error>\s*$/, '')
    .trim();

  const id = message.tool_call_id ?? '';
  const status = message.metadata?.tool_status?.[id];
  const recorded = message.metadata?.tool_result?.[id];

  const failed = Boolean(message.is_error || message.metadata?.isError || wrapper || status === 'error');
  const error = text(recorded?.error);
  return {
    failed,
    succeeded: !failed && status === 'success',
    payload,
    error: failed ? error || payload : '',
    errorType: recorded?.error_type ?? wrapper?.[1],
    output: error && payload.startsWith(error) ? payload.slice(error.length).trim() : payload,
  };
}
