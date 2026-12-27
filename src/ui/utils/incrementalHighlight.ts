import type { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { carryStyles } from '@utils/terminalText.js';

const MIN_TAIL_LINES = 20;
const CONTEXT_LINES = 4;
/** The tail may reach this share of the highlighted part before both are highlighted together. */
const TAIL_SHARE = 1 / 4;

/**
 * Highlights a growing code block without redoing all of it for every update.
 * Replay a few complete lines with the tail to retain nearby opening delimiters.
 * Longer constructs are reconciled on the next full pass.
 */
export class IncrementalHighlight {
  private source = '';
  private highlighted = '';
  private context = '';
  private lineCount = 0;
  private language?: string;

  highlight(code: string, language: string | undefined, highlighter: SyntaxHighlighter): string {
    const resolved = language || highlighter.detectLanguage(code);
    const continues = resolved === this.language && code.startsWith(this.source);
    if (!continues) this.rebase('', '', resolved);

    const wholeLines = code.slice(0, code.lastIndexOf('\n') + 1);
    const tailLines = countLines(wholeLines.slice(this.source.length));
    if (tailLines > Math.max(MIN_TAIL_LINES, this.lineCount * TAIL_SHARE)) {
      // The newline stays outside so that both halves join on a line boundary.
      this.rebase(wholeLines, this.run(wholeLines.slice(0, -1), resolved, highlighter) + '\n', resolved);
    }
    const tail = code.slice(this.source.length);
    if (!tail) return this.highlighted;
    const painted = this.run(this.context + tail, resolved, highlighter);
    return this.highlighted + (this.context ? carryStyles(painted.split('\n')).slice(CONTEXT_LINES).join('\n') : painted);
  }

  private run(code: string, language: string, highlighter: SyntaxHighlighter): string {
    return highlighter.highlight(code, { language, transient: true });
  }

  private rebase(source: string, highlighted: string, language: string): void {
    this.source = source;
    this.context = source.split('\n').slice(-CONTEXT_LINES - 1).join('\n');
    this.highlighted = highlighted;
    this.lineCount = countLines(source);
    this.language = language;
  }
}

function countLines(text: string): number {
  let count = 0;
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count++;
  return count;
}
