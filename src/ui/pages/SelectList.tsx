/** The one list. It fills the rows it is given, scrolls, filters and can be clicked. */
import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { SEPARATOR } from '@utils/format.js';
import { wrapAnsiText } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { useListWindow, WindowedList } from '../components/ListWindow.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useKeys, useWheel } from '../keys/KeyRouter.js';
import { typedText } from '../prompt/typedText.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { selectorText } from '../utils/formatters.js';
import { surfaceFrame } from '../utils/layout.js';
import type { Row } from './page.js';
import { rowLine, type RowsInView } from './rows.js';

/** Rows kept for the list itself before the detail gets any. */
const LIST_FIRST = 4;
/** The most a detail takes. */
const DETAIL_ROWS = 2;
/** The marker of the selected row. What belongs to a row starts below its label. */
const INDENT = 2;

const clean = (text: string) => stripVTControlCharacters(text);

export interface SelectListProps {
  view: RowsInView;
  /** Terminal rows to fill. */
  height: number;
  /** What is typed so far, if the view can be filtered. */
  filter?: string;
  /** False when something above the list has the page keys and the wheel. */
  paged?: boolean;
  /** Keys and clicks wait. */
  busy?: boolean;
  onSelect(id: string): void;
  onActivate(row: Row): void;
  onFilter?(text: string): void;
}

export function SelectList({ view, height, filter: typed = '', paged = true, busy = false, onSelect, onActivate, onFilter }: SelectListProps) {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const { items, every, actions, selected, filterable } = view;
  const filter = filterable ? typed : undefined;
  const width = Math.max(10, useContentWidth() - 5);
  const rows = [...items, ...actions];
  const index = selected ? rows.indexOf(selected) : -1;

  // Rows that a filter hides count too, so that nothing around the list moves while it is typed.
  const most = Math.max(every.length, items.length);
  // Below a long list the actions would be out of sight, and nobody would know that they are there.
  const pinned = most > 0 && actions.length + Math.min(LIST_FIRST, most) <= height ? actions.length : 0;
  const count = pinned ? most : most + actions.length;
  // The same for every row, so that the list does not move with the selection.
  const longest = useMemo(
    () => Math.max(0, ...[...every, ...actions].map(({ detail }) => detail ? wrapAnsiText(clean(detail), width).length : 0)),
    [every, actions, width],
  );
  const filterRow = filter !== undefined && (height > LIST_FIRST + pinned || filter !== '') ? 1 : 0;
  const free = height - filterRow - pinned;
  const detailRows = Math.max(0, Math.min(DETAIL_ROWS, longest, free - Math.min(LIST_FIRST, count)));
  const room = Math.max(1, free - detailRows);
  // Where everything fits, a blank row sets the parts apart, unless what is above the list needs that row.
  const gap = paged ? 1 : surfaceFrame(terminalRows).gap;
  const spare = room - count;
  const actionGap = pinned && spare > 0 ? gap : 0;
  const detailGap = detailRows && spare > actionGap ? gap : 0;
  const listed = pinned ? items : rows;
  const list = useListWindow({ count: listed.length, room, selected: Math.min(index, listed.length - 1) });

  const usable = rows.flatMap((row, at) => row.unavailable ? [] : [at]);
  const lastItem = usable.findLast(at => at < items.length) ?? -1;
  const go = (at: number | undefined) => {
    if (at !== undefined) onSelect(rows[at]!.id);
    return true;
  };
  /** Further down the items come first: an action is not what someone pages through a list for. */
  const end = index < lastItem ? lastItem : usable.at(-1);
  const move = (by: number) => go(by > 0
    ? usable.find(at => at >= Math.min(index + by, end ?? 0))
    : usable.findLast(at => at <= index + by) ?? usable[0]);
  useWheel(by => list.end - list.start < listed.length && move(by), paged && !busy);
  useKeys('surface', (action, press) => {
    if (busy) return false;
    const step = list.end - list.start;
    switch (action) {
      case 'up': return go(usable.findLast(at => at < index));
      case 'down': return go(usable.find(at => at > index));
      case 'pageUp': return paged && move(-step);
      case 'pageDown': return paged && move(step);
      case 'first': return paged && go(usable[0]);
      case 'last': return paged && go(end);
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

  const line = (row: Row) => (
    <Clickable key={row.id} onPress={row.unavailable || busy ? undefined : () => onActivate(row)}>
      <SelectionIndicator isSelected={row === selected}><RowText row={row} width={width}/></SelectionIndicator>
    </Clickable>
  );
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
      <Box flexDirection="column" flexShrink={0} height={Math.max(1, Math.min(count, room))}>
        {!items.length && filter && <Text {...theme.muted} wrap="truncate-end">Nothing matches "{filter}"</Text>}
        <WindowedList window={list}>{listed.slice(list.start, list.end).map(line)}</WindowedList>
      </Box>
      {pinned > 0 && <Box flexDirection="column" flexShrink={0} marginTop={actionGap}>{actions.map(line)}</Box>}
      {detailRows > 0 && (
        <Box height={detailRows} marginTop={detailGap} marginLeft={INDENT} overflow="hidden" flexShrink={0}>
          <Text {...theme.muted}>{selectorText(clean(selected?.detail ?? ''), width, detailRows)}</Text>
        </Box>
      )}
    </Box>
  );
}

function RowText({ row, width }: { row: Row; width: number }) {
  const theme = useTheme();
  const { label, facts } = rowLine(row, width);
  return (
    <Text {...(row.unavailable ? theme.muted : row.danger ? theme.danger : undefined)}>
      {label}
      {facts && <Text {...theme.muted}>{SEPARATOR}{facts}</Text>}
    </Text>
  );
}
