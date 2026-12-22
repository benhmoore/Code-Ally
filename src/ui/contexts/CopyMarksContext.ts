/**
 * Marks that tell copied text apart from the frame drawn around it.
 *
 * To copy a selection, its entries are rendered once more, off screen, at the
 * same width. In that render components tag decoration and logical lines with
 * a background color, which takes no space and so cannot change the layout.
 * On screen the marks do nothing.
 */

import { createContext, useContext } from 'react';
import { expandTabsAnsiAware, stripAnsi } from '@utils/terminalText.js';

export interface CopyMarks {
  /** Text whose rows belong together wherever the terminal width breaks it. Newlines separate lines. */
  line: (text: string) => string;
  /** One line that the caller has already wrapped. Pass the source if wrapping dropped spaces from it. */
  rows: (rows: readonly string[], source?: string) => string[];
  /** Gutters and borders beside the text. */
  decoration: (text: string) => string;
  /** A row that is only decoration. */
  rule: (text: string) => string;
}

export type CopyMark =
  | { kind: 'line'; id: number; /** Wrapping dropped a space before this row. */ spaced: boolean }
  | { kind: 'decoration' }
  | { kind: 'rule' };

const LINE = 254;
const SPACED_LINE = 253;
const DECORATION = 252;
const RULE = 251;
/** Red and green of decoration marks, so that a real background is not taken for one. */
const TAG = 173;

const NO_MARKS: CopyMarks = {
  line: text => text,
  rows: rows => [...rows],
  decoration: text => text,
  rule: text => text,
};

export const CopyMarksContext = createContext<CopyMarks>(NO_MARKS);
export const useCopyMarks = (): CopyMarks => useContext(CopyMarksContext);

function tag(text: string, kind: number, high: number, low: number): string {
  if (!text) return text;
  const open = `\x1b[48;2;${kind};${high};${low}m`;
  // Text may bring its own resets.
  return `${open}${text.replace(/\x1b\[(?:0|49)?m/g, reset => reset + open)}\x1b[49m`;
}

/** Marks for one off-screen render. */
export function createCopyMarks(): CopyMarks {
  let last = 0;
  const lineTag = (text: string, id: number, spaced = false) => tag(text, spaced ? SPACED_LINE : LINE, id >> 8, id & 0xff);
  const nextId = () => (last = (last + 1) & 0xffff);
  return {
    line: text => text.split('\n').map(line => lineTag(line, nextId())).join('\n'),
    rows: (rows, source) => {
      const id = nextId();
      const rest = source === undefined ? undefined : stripAnsi(expandTabsAnsiAware(source));
      let at = 0;
      return rows.map(row => {
        const text = stripAnsi(row);
        const found = rest?.indexOf(text, at) ?? 0;
        const spaced = found > at;
        at = Math.max(found, at) + text.length;
        return lineTag(row, id, spaced);
      });
    },
    decoration: text => tag(text, DECORATION, TAG, TAG),
    rule: text => tag(text, RULE, TAG, TAG),
  };
}

/** The mark a 24-bit background stands for. */
export function readCopyMark(red: number, green: number, blue: number): CopyMark | undefined {
  if (red === LINE || red === SPACED_LINE) return { kind: 'line', id: (green << 8) | blue, spaced: red === SPACED_LINE };
  if (green !== TAG || blue !== TAG) return undefined;
  return red === DECORATION ? { kind: 'decoration' } : red === RULE ? { kind: 'rule' } : undefined;
}
