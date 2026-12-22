import type { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';

const MIN_TAIL_LINES = 20;
/** The tail may reach this share of the highlighted part before both are highlighted together. */
const TAIL_SHARE = 1 / 4;

/**
 * Highlights a growing code block without redoing all of it for every update.
 * Lines added since the last full pass are highlighted on their own, so a
 * construct spanning that boundary is colored correctly at the next full pass.
 */
export class IncrementalHighlight {
  private source = '';
  private highlighted = '';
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
    return this.highlighted + (tail && this.run(tail, resolved, highlighter));
  }

  private run(code: string, language: string, highlighter: SyntaxHighlighter): string {
    return highlighter.highlight(code, { language, transient: true });
  }

  private rebase(source: string, highlighted: string, language: string): void {
    this.source = source;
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
