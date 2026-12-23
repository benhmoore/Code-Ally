/** The one list. It fills the rows it is given, scrolls, filters and can be clicked. */
import React, { useRef } from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { visibleLength } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useKeys } from '../keys/KeyRouter.js';
import type { KeyPress } from '../keys/keymap.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { selectorText } from '../utils/formatters.js';
import { slideWindow } from '../utils/layout.js';
import type { Row } from './page.js';

/** A list longer than this is worth filtering. */
export const FILTER_FROM = 9;

const DETAIL_ROWS = 2;
const SEPARATOR = ` ${GLYPHS.separator} `;
/** Rows kept for the list itself before the detail gets any. */
const LIST_FIRST = 4;

const clean = (text: string) => stripVTControlCharacters(text);

/** Every word has to be somewhere in the row. */
export function filterRows(rows: readonly Row[], filter: string): readonly Row[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter(row => {
    const text = [row.label, row.meta, row.detail, row.current && 'current'].filter(Boolean).join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** The row in use: the chosen one while it is there, else the first that can be used. */
export function selectedRow(rows: readonly Row[], ...wanted: readonly (string | undefined)[]): Row | undefined {
  const usable = rows.filter(row => !row.unavailable);
  for (const id of wanted) {
    const row = id !== undefined && usable.find(item => item.id === id);
    if (row) return row;
  }
  return usable[0];
}

/** What a press adds to a filter, if it is text at all. */
function typedText({ input, key, pasted }: KeyPress): string {
  if (key.ctrl || key.meta || key.super || key.return || key.escape || key.tab) return '';
  const text = clean(input).replace(/\s+/g, ' ');
  // Named keys, such as arrows, arrive without text of their own.
  return pasted || Array.from(text).every(character => character >= ' ') ? text : '';
}

export interface SelectListProps {
  /** Already filtered. */
  rows: readonly Row[];
  selected?: Row;
  /** Terminal rows to fill. */
  height: number;
  /** Give the text to let typing filter the list. */
  filter?: string;
  /** False when something above the list has the page keys. */
  paged?: boolean;
  /** Keys and clicks wait. */
  busy?: boolean;
  onSelect(id: string): void;
  onActivate(row: Row): void;
  onFilter?(text: string): void;
}

export function SelectList({ rows, selected, height, filter, paged = true, busy = false, onSelect, onActivate, onFilter }: SelectListProps) {
  const theme = useTheme();
  const width = Math.max(10, useContentWidth() - 5);
  const index = selected ? rows.indexOf(selected) : -1;

  const hasDetails = rows.some(row => row.detail);
  const filterRow = filter !== undefined && (height > LIST_FIRST || filter !== '') ? 1 : 0;
  const detailRows = hasDetails ? Math.max(0, Math.min(DETAIL_ROWS, height - filterRow - LIST_FIRST)) : 0;
  const room = Math.max(1, height - filterRow - detailRows);
  // Both markers keep their row while there is anything to scroll, so rows do not jump.
  const markers = rows.length > room && room >= 3;
  const size = markers ? room - 2 : room;
  const start = useRef(0);
  start.current = slideWindow({ start: start.current, size, count: rows.length, selected: Math.max(0, index) });
  const above = start.current;
  const below = Math.max(0, rows.length - above - size);

  useKeys('surface', (action, press) => {
    if (busy) return false;
    const usable = rows.flatMap((row, at) => row.unavailable ? [] : [at]);
    const go = (at: number | undefined) => {
      if (at !== undefined) onSelect(rows[at]!.id);
      return true;
    };
    const page = (step: number) => {
      const target = index + step;
      return go(step > 0 ? usable.find(at => at >= target) ?? usable.at(-1) : usable.findLast(at => at <= target) ?? usable[0]);
    };
    switch (action) {
      case 'up': return go(usable.findLast(at => at < index));
      case 'down': return go(usable.find(at => at > index));
      case 'pageUp': return paged && page(-size);
      case 'pageDown': return paged && page(size);
      case 'first': return paged && go(usable[0]);
      case 'last': return paged && go(usable.at(-1));
      case 'select':
        if (selected) onActivate(selected);
        return true;
    }
    if (filter === undefined || !onFilter) return false;
    if (action === 'erase') {
      if (filter) onFilter(Array.from(filter).slice(0, -1).join(''));
      return true;
    }
    const text = typedText(press);
    // A filter does not start with a space.
    if (!(filter + text).trim() || !text) return false;
    onFilter(filter + text);
    return true;
  });

  return (
    <Box flexDirection="column" flexShrink={0}>
      {filterRow > 0 && (
        <Text wrap="truncate-start">
          {filter ? <>Filter {filter}<Text {...theme.cursor}> </Text></> : <Text {...theme.muted}>Type to filter</Text>}
        </Text>
      )}
      {!rows.length && filter && <Text {...theme.muted}>Nothing matches “{filter}”</Text>}
      {markers && <Text {...theme.muted}>{above > 0 ? `↑ ${above} more` : ' '}</Text>}
      {rows.slice(above, above + size).map(row => (
        <Clickable key={row.id} onPress={row.unavailable || busy ? undefined : () => onActivate(row)}>
          <SelectionIndicator isSelected={row === selected}><RowText row={row} width={width}/></SelectionIndicator>
        </Clickable>
      ))}
      {markers && <Text {...theme.muted}>{below > 0 ? `↓ ${below} more` : ' '}</Text>}
      {detailRows > 0 && (
        <Box height={detailRows} overflow="hidden" flexShrink={0}>
          <Text {...theme.muted}>{selected?.detail ? selectorText(clean(selected.detail), width * detailRows) : ' '}</Text>
        </Box>
      )}
    </Box>
  );
}

/** The label says which row it is, so it gives way to what is beside it only down to two thirds of the row. */
function RowText({ row, width }: { row: Row; width: number }) {
  const theme = useTheme();
  const label = clean(row.label);
  const meta = [row.current && 'current', row.meta, row.unavailable].filter(Boolean).join(SEPARATOR);
  const labelWidth = Math.max(Math.ceil(width * 2 / 3), width - (meta ? visibleLength(meta) + SEPARATOR.length : 0));
  const shown = selectorText(label, labelWidth);
  const left = width - visibleLength(shown) - SEPARATOR.length;
  return (
    <Text {...(row.unavailable ? theme.muted : row.danger ? theme.danger : undefined)}>
      {shown}
      {meta && left > 2 && <Text {...theme.muted}>{SEPARATOR}{selectorText(clean(meta), left)}</Text>}
    </Text>
  );
}
