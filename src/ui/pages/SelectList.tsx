/** The one list. It fills the rows it is given, scrolls, filters and can be clicked. */
import React from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { visibleLength } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { useListWindow, WindowedList } from '../components/ListWindow.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useKeys } from '../keys/KeyRouter.js';
import type { KeyPress } from '../keys/keymap.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { selectorText } from '../utils/formatters.js';
import type { Row } from './page.js';
import { SEPARATOR, joined } from '@utils/format.js';

/** A list longer than this is worth filtering. */
export const FILTER_FROM = 9;
/** Rows kept for the list itself before the detail gets any. */
const LIST_FIRST = 4;

const clean = (text: string) => stripVTControlCharacters(text);

/** What a press adds to a filter, if it is text at all. */
function typedText({ input, key, pasted }: KeyPress): string {
  if (key.ctrl || key.meta || key.super || key.return || key.escape || key.tab) return '';
  const text = clean(input).replace(/\s+/g, ' ');
  // Named keys, such as arrows, arrive without text of their own.
  return pasted || Array.from(text).every(character => character >= ' ') ? text : '';
}

export interface SelectListProps {
  /** Those that match the filter. */
  rows: readonly Row[];
  /** With those that do not. They set the height, so that filtering does not move what is around the list. */
  every?: readonly Row[];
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

export function SelectList({ rows, every = rows, selected, height, filter, paged = true, busy = false, onSelect, onActivate, onFilter }: SelectListProps) {
  const theme = useTheme();
  const width = Math.max(10, useContentWidth() - 5);
  const index = selected ? rows.indexOf(selected) : -1;

  // The same for every row, so that the list does not move with the selection.
  const longest = Math.max(0, ...every.map(row => visibleLength(clean(row.detail ?? ''))));
  const filterRow = filter !== undefined && (height > LIST_FIRST || filter !== '') ? 1 : 0;
  const detailRows = Math.max(0, Math.min(2, Math.ceil(longest / width), height - filterRow - Math.min(LIST_FIRST, every.length)));
  const room = Math.max(1, height - filterRow - detailRows);
  const view = useListWindow({ count: rows.length, room, selected: index });
  const step = view.end - view.start;

  useKeys('surface', (action, press) => {
    if (busy) return false;
    const usable = rows.flatMap((row, at) => row.unavailable ? [] : [at]);
    const go = (at: number | undefined) => {
      if (at !== undefined) onSelect(rows[at]!.id);
      return true;
    };
    const page = (by: number) => {
      const target = index + by;
      return go(by > 0 ? usable.find(at => at >= target) ?? usable.at(-1) : usable.findLast(at => at <= target) ?? usable[0]);
    };
    switch (action) {
      case 'up': return go(usable.findLast(at => at < index));
      case 'down': return go(usable.find(at => at > index));
      case 'pageUp': return paged && page(-step);
      case 'pageDown': return paged && page(step);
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
        filter ? (
          <Box>
            <Box flexShrink={0}><Text>Filter </Text></Box>
            <Text wrap="truncate-start">{filter}<Text {...theme.cursor}> </Text></Text>
          </Box>
        ) : <Text {...theme.muted} wrap="truncate-end">Type to filter</Text>
      )}
      <Box flexDirection="column" flexShrink={0} height={Math.max(1, Math.min(every.length, room))}>
        {!rows.length && filter && <Text {...theme.muted} wrap="truncate-end">Nothing matches “{filter}”</Text>}
        <WindowedList window={view}>
          {rows.slice(view.start, view.end).map(row => (
            <Clickable key={row.id} onPress={row.unavailable || busy ? undefined : () => onActivate(row)}>
              <SelectionIndicator isSelected={row === selected}><RowText row={row} width={width}/></SelectionIndicator>
            </Clickable>
          ))}
        </WindowedList>
      </Box>
      {detailRows > 0 && (
        <Box height={detailRows} overflow="hidden" flexShrink={0}>
          <Text {...theme.muted}>{selectorText(clean(selected?.detail ?? ''), width, detailRows)}</Text>
        </Box>
      )}
    </Box>
  );
}

/** The label says which row it is, so it gives way to what is beside it only down to two thirds of the row. */
function RowText({ row, width }: { row: Row; width: number }) {
  const theme = useTheme();
  const label = clean(row.label);
  const meta = joined(row.current && 'current', row.meta, row.unavailable);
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
