/** Text wrapped by us rather than by Ink, so that rows keep their indentation, their style and their copy marks. */
import React from 'react';
import { Text } from 'ink';
import { expandTabsAnsiAware, stripAnsi, visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import { useCopyMarks, type CopyMarks } from '../contexts/CopyMarksContext.js';
import type { Style } from '@utils/terminalStyle.js';

export interface LineLayout {
  width: number;
  /** In front of every row: spaces, or gutters already marked as decoration. */
  indent?: string;
  /** In front of the first row, and as blank space in front of the others. Not copied. */
  gutter?: string;
  /** Part of the text in front of the first row, such as a bullet. Later rows align with the text after it. */
  lead?: string;
}

/** Leading spaces and a bullet that belong to a line, which its wrapped rows align with. */
const OWN_LEAD = /^\s*(?:[•◦▪‣*–-]\s+)?/;

/** The rows of a text as drawn. */
export function layoutLines(text: string, { width, indent = '', gutter = '', lead = '' }: LineLayout, marks: CopyMarks): string[] {
  const blank = ' '.repeat(visibleLength(gutter));
  const room = Math.max(1, width - visibleLength(indent) - blank.length);
  return expandTabsAnsiAware(text).split('\n').flatMap((line, index) => {
    const own = OWN_LEAD.exec(stripAnsi(line))![0];
    // A styled lead stays in the text, where wrapping can keep its style.
    const [ownLead, body] = own && line.startsWith(own) && visibleLength(own) < room / 2 ? [own, line.slice(own.length)] : ['', line];
    const start = (index === 0 ? lead : ' '.repeat(visibleLength(lead))) + ownLead;
    const hang = ' '.repeat(visibleLength(start));
    const rows = wrapAnsiText(body, Math.max(1, room - hang.length));
    return marks.rows([start + rows[0]!, ...rows.slice(1)], start + body)
      .map((row, at) => `${indent}${marks.decoration(index + at === 0 ? gutter : blank)}${at === 0 ? '' : hang}${row}`);
  });
}

export const Lines = React.memo(function Lines({ text, style, ...layout }: LineLayout & { text: string; style?: Style }) {
  const marks = useCopyMarks();
  return <Text {...style}>{layoutLines(text, layout, marks).join('\n')}</Text>;
});
