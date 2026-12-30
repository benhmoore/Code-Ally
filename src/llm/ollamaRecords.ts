/** Decode native chat records across arbitrary network boundaries. The last
 * record may be terminated by EOF. Stop parsing as soon as the caller breaks. */
export class OllamaRecords {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private pending = '';

  *read(chunk?: Uint8Array): Generator<Record<string, unknown>> {
    this.pending += this.decoder.decode(chunk, { stream: chunk !== undefined });
    const lines = this.pending.split('\n');
    this.pending = chunk === undefined ? '' : lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('Invalid Ollama response record');
      }
      yield record;
    }
  }
}
