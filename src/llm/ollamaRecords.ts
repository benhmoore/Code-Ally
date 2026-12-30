import type { Message } from '../types/index.js';

/** Tool entries can still need shared tool-call repair. Only validate the envelope here. */
export function ollamaMessage(value: unknown): Partial<Message> {
  if (value === undefined) return {}; // Usage-only completion record.
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Ollama message');
  const message = value as Partial<Message>;
  for (const key of ['content', 'thinking'] as const) {
    if (message[key] !== undefined && typeof message[key] !== 'string') throw new Error(`Invalid Ollama message.${key}`);
  }
  if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) {
    throw new Error('Invalid Ollama message.tool_calls');
  }
  return message;
}

/** Decode one NDJSON record at a time. Bytes after completion may never be consumed. */
export class OllamaRecords {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private pending = '';

  *read(chunk?: Uint8Array): Generator<Record<string, unknown>> {
    // LF cannot be part of a UTF-8 multibyte sequence. Find it before decoding
    // so a damaged next record cannot invalidate an earlier complete one.
    let start = 0;
    do {
      const end = chunk?.indexOf(10, start) ?? -1;
      if (chunk && end < 0) {
        this.pending += this.decoder.decode(chunk.subarray(start), { stream: true });
        return;
      }
      const line = this.pending + this.decoder.decode(chunk?.subarray(start, end));
      this.pending = '';
      start = end + 1;
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('Invalid Ollama response record');
      }
      yield record;
    } while (chunk && start < chunk.length);
  }
}
