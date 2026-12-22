/**
 * What a tool message says happened, read from its recorded metadata.
 *
 * The message text is written for the model and is not a data format: command
 * output can itself look like a result. Only sessions saved before results
 * became plain text hold a JSON envelope in the text, so it is parsed only
 * where no status was recorded.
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

/** Span of the balanced JSON object starting at index 0, or -1. */
function leadingObjectEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return index + 1;
  }
  return -1;
}

function parseEnvelope(payload: string): Record<string, unknown> | null {
  if (!payload.startsWith('{')) return null;
  const candidates = [payload];
  // Harness notices may follow the envelope.
  const end = leadingObjectEnd(payload);
  if (end > 0 && end < payload.length) candidates.push(payload.slice(0, end));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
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
  const envelope = parseEnvelope(payload);
  const reported = status === undefined ? envelope : null;

  const failed = Boolean(message.is_error || message.metadata?.isError || wrapper || status === 'error'
    || reported?.success === false || text(reported?.error));
  const error = text(recorded?.error) || text(envelope?.error);
  const plain = error && payload.startsWith(error) ? payload.slice(error.length).trim() : payload;
  return {
    failed,
    succeeded: !failed && (status === 'success' || reported?.success === true),
    payload,
    error: failed ? error || payload : '',
    errorType: recorded?.error_type ?? wrapper?.[1] ?? (text(envelope?.error_type) || undefined),
    output: envelope && ('success' in envelope || 'error' in envelope)
      ? [envelope.stderr, envelope.output ?? envelope.content].map(text).filter(Boolean).join('\n')
      : plain,
  };
}
