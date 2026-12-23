/** Which rows of a list are in view, and the lines that count the others. */
import React, { useRef } from 'react';
import { Text } from 'ink';
import { useTheme } from '../theme/ThemeProvider.js';
import { slideWindow } from '../utils/layout.js';

/** Rows the two lines that count take. */
const MARKER_ROWS = 2;

export interface ListWindow {
  /** The rows in view, as for `slice`. */
  start: number;
  end: number;
  /** Rows out of view, where there is room to count them. */
  above: number;
  below: number;
}

/**
 * `room` is what the rows and the lines that count have together. All of it is
 * used at every place in the list, and a row at the edge is shown rather than
 * counted, since both take one line. So nothing jumps as the selection moves.
 */
export function useListWindow({ count, room, selected }: { count: number; room: number; selected: number }): ListWindow {
  const kept = useRef(0);
  const counted = count > room && room > MARKER_ROWS;
  const size = Math.max(1, counted ? room - MARKER_ROWS : room);
  kept.current = slideWindow({ start: kept.current, size, count, selected: Math.max(0, selected) });
  const start = kept.current;
  const end = Math.min(count, start + size);
  if (!counted) return { start, end, above: 0, below: 0 };
  // At either end the line that would count nothing, or a single row, is a row of the list.
  const most = room - 1;
  if (start <= 1) return { start: 0, end: most, above: 0, below: count - most };
  if (end >= count - 1) return { start: count - most, end: count, above: count - most, below: 0 };
  return { start, end, above: start, below: count - end };
}

export function WindowedList({ window: { above, below }, children }: { window: ListWindow; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <>
      {above > 0 && <Text {...theme.muted}>↑ {above} more</Text>}
      {children}
      {below > 0 && <Text {...theme.muted}>↓ {below} more</Text>}
    </>
  );
}
