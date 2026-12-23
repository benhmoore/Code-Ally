/** Markdown that is still arriving: what can be shown, and how to avoid reparsing it. */
import type { Token } from 'marked';
import { markdown } from '../transcript/markdown/inline.js';

// A definition anywhere restyles links in every other block.
const LINK_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

/**
 * Parses growing Markdown into the same blocks as a full parse, reusing the ones
 * that later text can no longer change. Reused blocks keep their identity, so
 * memoized renderers skip them.
 */
export class IncrementalBlocks<T> {
  private settledSource = '';
  private settled: T[] = [];

  constructor(private readonly convert: (tokens: Token[]) => T[]) {}

  parse(content: string): T[] {
    // A trailing CR may be the first half of a CRLF.
    const source = content.includes('\r') ? content.replace(/\r$/, '').replace(/\r\n?/g, '\n') : content;
    if (LINK_DEFINITION.test(source)) {
      this.reset();
      return this.convert(markdown.lexer(source));
    }
    if (!source.startsWith(this.settledSource)) this.reset();

    const pending = source.slice(this.settledSource.length);
    const tokens = markdown.lexer(pending);
    const boundary = settledBoundary(tokens);
    const raw = tokens.slice(0, boundary).map(token => token.raw).join('');
    if (raw && pending.startsWith(raw)) {
      this.settled = [...this.settled, ...this.convert(tokens.slice(0, boundary))];
      this.settledSource += raw;
      return [...this.settled, ...this.convert(tokens.slice(boundary))];
    }
    return [...this.settled, ...this.convert(tokens)];
  }

  private reset(): void {
    this.settledSource = '';
    this.settled = [];
  }
}

/**
 * Index of the first token that later text could still change. Blocks settle once
 * a blank line and one whole line follow them: until that line ends it could
 * still turn out to continue a list above the blank line.
 */
function settledBoundary(tokens: readonly Token[]): number {
  let hasWholeLine = false;
  for (let index = tokens.length - 1; index > 0; index--) {
    const token = tokens[index]!;
    if (token.type === 'space') continue;
    hasWholeLine ||= index < tokens.length - 1 || token.raw.includes('\n');
    if (hasWholeLine && tokens[index - 1]!.type === 'space') return index;
  }
  return 0;
}

// Only markers so far: "-" may become a list, a rule or a heading underline.
const UNDECIDED_LINE = /^[\s\-*+_=#>`~:|]*(?:\d{1,9}[.)]?)?\s*$/;
// Fence labels and table rows are drawn once complete.
const UNFINISHED_LINE = /^\s*(?:`{3}|~{3}|\|)/;

/** Hold back a trailing line whose block type is unknown, so it is not drawn one way and then another. */
export function presentableMarkdown(content: string): string {
  const lineStart = content.lastIndexOf('\n') + 1;
  const line = content.slice(lineStart);
  const complete = UNDECIDED_LINE.test(line) || UNFINISHED_LINE.test(line) ? content.slice(0, lineStart) : content;

  // A table header reads as a paragraph until its delimiter row arrives.
  const text = complete.trimEnd();
  const lastStart = text.lastIndexOf('\n') + 1;
  if (!/^\s*\|/.test(text.slice(lastStart))) return text;
  const previousStart = text.lastIndexOf('\n', lastStart - 2) + 1;
  const followsRow = lastStart > 0 && /^\s*\|/.test(text.slice(previousStart, lastStart));
  return followsRow ? text : text.slice(0, lastStart).trimEnd();
}
