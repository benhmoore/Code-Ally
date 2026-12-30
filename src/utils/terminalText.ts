/**
 * ANSI-aware helpers for terminal text layout.
 *
 * Ink and chalk strings can contain escape sequences that should not count
 * toward visible width. These helpers keep truncation and padding stable for
 * highlighted code and other styled terminal output.
 *
 * Two families are recognised: CSI sequences (styling, cursor movement) and
 * OSC strings terminated by BEL or ST (hyperlinks, titles).
 */

import stringWidth from 'string-width';
import { HYPERLINK_CLOSE } from './terminal.js';

const CSI_SEQUENCE = '\\x1b\\[[0-?]*[ -/]*[@-~]';
const OSC_SEQUENCE = '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)';
const ANSI_SEQUENCE_PATTERN = new RegExp(`${CSI_SEQUENCE}|${OSC_SEQUENCE}`, 'g');
const ANSI_SEQUENCE_AT_START_PATTERN = new RegExp(`^(?:${CSI_SEQUENCE}|${OSC_SEQUENCE})`);
const HYPERLINK_OPEN_PATTERN = /^\x1b\]8;[^;]*;(?<url>[^\x07\x1b]*)(?:\x07|\x1b\\)/;
const ANSI_RESET = '\x1b[0m';

/**
 * Remove ANSI escape sequences from a terminal string.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE_PATTERN, '');
}

/**
 * Expand tabs while preserving ANSI escape sequences.
 */
export function expandTabsAnsiAware(text: string, tabWidth: number = 4): string {
  let result = '';
  let column = 0;
  let index = 0;

  while (index < text.length) {
    const remaining = text.slice(index);
    const ansiMatch = remaining.match(ANSI_SEQUENCE_AT_START_PATTERN);

    if (ansiMatch?.[0]) {
      result += ansiMatch[0];
      index += ansiMatch[0].length;
      continue;
    }

    const char = readCharacter(text, index);
    if (!char) {
      break;
    }

    if (char === '\t') {
      const spacesToAdd = tabWidth - (column % tabWidth);
      result += ' '.repeat(spacesToAdd);
      column += spacesToAdd;
    } else {
      result += char;
      column = char === '\n' ? 0 : column + getCharacterWidth(char);
    }

    index += char.length;
  }

  return result;
}

/**
 * Return display width for a terminal string, excluding ANSI sequences.
 */
export function visibleLength(text: string, tabWidth: number = 4): number {
  const expanded = expandTabsAnsiAware(text, tabWidth);
  let width = 0;

  const plain = stripAnsi(expanded);
  for (let index = 0, char; (char = readCharacter(plain, index)); index += char.length) {
    width += getCharacterWidth(char);
  }

  return width;
}

/**
 * Pad a styled string to a visible width.
 */
export function padAnsiToWidth(text: string, width: number, tabWidth: number = 4): string {
  const expanded = expandTabsAnsiAware(text, tabWidth);
  const paddingNeeded = Math.max(0, width - visibleLength(expanded, tabWidth));
  return expanded + ' '.repeat(paddingNeeded);
}

/**
 * Truncate a styled string to a visible width without cutting ANSI sequences.
 */
export function truncateAnsiToWidth(text: string, width: number, ellipsis: string = '…'): string {
  if (width <= 0) {
    return '';
  }

  const expanded = expandTabsAnsiAware(text);
  if (visibleLength(expanded) <= width) {
    return expanded;
  }

  const ellipsisWidth = visibleLength(ellipsis);
  const contentWidth = Math.max(0, width - ellipsisWidth);
  let result = '';
  let usedWidth = 0;
  let index = 0;
  let sawAnsi = false;
  // A hyperlink cut off by truncation must still be closed, or it would
  // swallow whatever is printed after the ellipsis.
  let hyperlinkOpen = false;

  while (index < expanded.length && usedWidth < contentWidth) {
    const remaining = expanded.slice(index);
    const ansiMatch = remaining.match(ANSI_SEQUENCE_AT_START_PATTERN);

    if (ansiMatch?.[0]) {
      sawAnsi = true;
      const hyperlink = ansiMatch[0].match(HYPERLINK_OPEN_PATTERN);
      if (hyperlink) {
        hyperlinkOpen = (hyperlink.groups?.url ?? '') !== '';
      }
      result += ansiMatch[0];
      index += ansiMatch[0].length;
      continue;
    }

    const char = readCharacter(expanded, index);
    if (!char) {
      break;
    }

    const charWidth = getCharacterWidth(char);
    if (usedWidth + charWidth > contentWidth) {
      break;
    }

    result += char;
    usedWidth += charWidth;
    index += char.length;
  }

  return result + (hyperlinkOpen ? HYPERLINK_CLOSE : '') + ellipsis + (sawAnsi ? ANSI_RESET : '');
}

export interface WrapOptions {
  /**
   * Keep every character, including the whitespace at break points. Required
   * for editable buffers where each character must map to a screen cell and the
   * concatenation of the returned lines must equal the input line. When false
   * (the default) the wrapper behaves like normal display word-wrap: the space
   * at a soft break is dropped and leading whitespace on continuation lines is
   * trimmed.
   */
  preserveWhitespace?: boolean;
  /** Expand tabs to spaces before wrapping. Default true. */
  expandTabs?: boolean;
  /** Tab stop width used when expandTabs is true. Default 4. */
  tabWidth?: number;
}

/**
 * Wrap styled terminal text to a visible width.
 *
 * The single wrapping engine for the UI. It is ANSI-aware (escape sequences do
 * not count toward width and never force a break), wide-character aware (CJK and
 * emoji count as two columns), and word-aware (it breaks at spaces and only
 * hard-breaks words longer than the full width). Each row carries its own styles.
 *
 * Every source line (split on "\n") yields at least one visual line, so blank
 * lines are preserved. In preserve mode the concatenation of the returned lines
 * for a given source line equals that source line exactly.
 */
export function wrapAnsiText(text: string, width: number, options: WrapOptions = {}): string[] {
  const { preserveWhitespace = false, expandTabs = true, tabWidth = 4 } = options;

  if (width <= 0) {
    return text.split('\n');
  }

  const result: string[] = [];
  for (const sourceLine of text.split('\n')) {
    const line = expandTabs ? expandTabsAnsiAware(sourceLine, tabWidth) : sourceLine;
    const rows: string[] = [];
    wrapVisualLine(line, width, preserveWhitespace, rows);
    result.push(...carryStyles(rows));
  }
  return result;
}

/**
 * Wrap a single hard line (no newlines) into one or more visual lines, pushing
 * them onto `out`. Always pushes at least one line for the source line.
 */
function wrapVisualLine(line: string, width: number, preserveWhitespace: boolean, out: string[]): void {
  const startLength = out.length;

  let current = '';
  let currentWidth = 0;
  // Most recent space run inside `current`, used as a soft-break opportunity.
  let breakStart = -1; // index where the space run begins
  let breakEnd = -1; // index just past the space run
  let trimLeadingSpace = false; // continuation line started by a soft break (display mode)

  let index = 0;
  while (index < line.length) {
    const remaining = line.slice(index);
    const ansiMatch = remaining.match(ANSI_SEQUENCE_AT_START_PATTERN);
    if (ansiMatch?.[0]) {
      current += ansiMatch[0]; // zero width: attach without affecting wrapping
      index += ansiMatch[0].length;
      continue;
    }

    const char = readCharacter(line, index);
    if (!char) {
      break;
    }
    index += char.length;

    const isSpace = char === ' ';
    const charWidth = getCharacterWidth(char);

    if (isSpace && trimLeadingSpace && current.length === 0) {
      continue; // drop leading whitespace on a soft-wrapped continuation line
    }

    if (currentWidth + charWidth <= width) {
      if (isSpace) {
        // Record (or extend) the space run as the latest break opportunity.
        if (breakEnd !== current.length) {
          breakStart = current.length;
        }
        current += char;
        currentWidth += charWidth;
        breakEnd = current.length;
      } else {
        current += char;
        currentWidth += charWidth;
        trimLeadingSpace = false;
      }
      continue;
    }

    // --- The character does not fit: wrap. ---
    if (isSpace) {
      if (preserveWhitespace) {
        // Keep the space; start a fresh line carrying it.
        out.push(current);
        current = char;
        currentWidth = charWidth;
        breakStart = 0;
        breakEnd = current.length;
      } else {
        // Drop the breaking space and trim any further leading spaces.
        out.push(current);
        current = '';
        currentWidth = 0;
        breakStart = breakEnd = -1;
        trimLeadingSpace = true;
      }
      continue;
    }

    if (breakStart > 0) {
      // Break at the last space run. In display mode the spaces are dropped.
      const head = preserveWhitespace ? current.slice(0, breakEnd) : current.slice(0, breakStart);
      const tail = current.slice(breakEnd);
      out.push(head);
      current = tail + char;
      currentWidth = visibleLength(current);
    } else {
      // No break opportunity: hard-break the over-long word.
      if (current) out.push(current);
      current = char;
      currentWidth = charWidth;
    }
    breakStart = breakEnd = -1;
    trimLeadingSpace = false;
  }

  if (current.length > 0 || out.length === startLength) {
    out.push(current);
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Columns the terminal gives one character. Agrees with Ink, or its rows and ours would break apart. */
function getCharacterWidth(char: string): number {
  if (char.length === 1 && char < '\x80') return char === '\n' || char === '\r' ? 0 : 1;
  return stringWidth(char);
}

/** What the reader sees as one character. An emoji can be several code points. */
function readCharacter(text: string, index: number): string | undefined {
  if (index >= text.length) return undefined;
  if (text.charCodeAt(index) < 128 && !(text.charCodeAt(index + 1) >= 0x300)) return text[index];
  // Bound ordinary lookahead, but grow it for long clusters. A final high
  // surrogate in the sample may still join the preceding character.
  for (let size = 64; ; size *= 2) {
    const [first] = graphemes.segment(text.slice(index, index + size));
    if (index + size >= text.length || first!.segment.length < size - 1) return first!.segment;
  }
}

const HYPERLINK_SEQUENCE = /^\x1b\]8;/;

/** The SGR code that ends a style, or undefined for one that starts none. */
function closingCode(code: number): number | undefined {
  if (code === 1 || code === 2) return 22;
  if (code === 3 || code === 4 || code === 7 || code === 8 || code === 9) return code + 20;
  if ((code >= 30 && code <= 38) || (code >= 90 && code <= 97)) return 39;
  if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) return 49;
  return undefined;
}

/** End styles and links at each break and start them again below it, since rows are painted apart. */
export function carryStyles(rows: string[]): string[] {
  if (rows.length < 2 || !rows.some(row => row.includes('\x1b'))) return rows;
  const styles = new Map<string, number>();
  let link = '';
  return rows.map(row => {
    const open = [...styles.keys()].join('') + link;
    for (const [sequence] of row.matchAll(ANSI_SEQUENCE_PATTERN)) {
      if (HYPERLINK_SEQUENCE.test(sequence)) {
        link = sequence.match(HYPERLINK_OPEN_PATTERN)?.groups?.url ? sequence : '';
      } else if (sequence.endsWith('m')) {
        const code = Number.parseInt(sequence.slice(2), 10) || 0;
        const closes = closingCode(code);
        if (closes !== undefined) styles.set(sequence, closes);
        else for (const [style, end] of styles) if (code === 0 || code === end) styles.delete(style);
      }
    }
    const close = (link && HYPERLINK_CLOSE) + [...new Set(styles.values())].map(code => `\x1b[${code}m`).join('');
    return open + row + close;
  });
}

/** The end of a text, as much as fits. */
function lastCells(text: string, width: number): string {
  let kept = '';
  let used = 0;
  for (const character of Array.from(text).reverse()) {
    used += visibleLength(character);
    if (used > width) break;
    kept = character + kept;
  }
  return kept;
}

/** Shorten from the middle. A path keeps its file name while there is room for it. */
export function truncateMiddle(text: string, width: number): string {
  if (visibleLength(text) <= width) return text;
  if (width <= 1) return width === 1 ? '…' : '';
  const room = width - 1;
  const name = text.slice(text.lastIndexOf('/', text.length - 2));
  const end = name.startsWith('/') && visibleLength(name) <= room ? Math.max(visibleLength(name), Math.floor(room / 2))
    : Math.floor(room / 2);
  const tail = lastCells(text, end);
  return `${truncateAnsiToWidth(text, room - visibleLength(tail), '')}…${tail}`;
}

/** Text with its control and direction characters written out, so that it cannot look like something else. */
export const showControls = (text: string): string =>
  text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, character => {
    const code = character.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
