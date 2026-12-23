/** Which rows of a list are in view, and the lines that count the others. */
import React, { useRef } from 'react';
import { Text } from 'ink';
import { useTheme } from '../theme/ThemeProvider.js';
import { slideWindow } from '../utils/layout.js';

/** Rows the two lines that count take. */
export const MARKER_ROWS = 2;

export interface ListWindow {
  /** The rows in view, as for `slice`. */
  start: number;
  end: number;
  count: number;
  /** Whether what is out of view is counted. Both lines keep their row then, so the list does not jump. */
  counted: boolean;
}

/** `room` is what the list and the lines that count have together. */
export function useListWindow({ count, room, selected }: { count: number; room: number; selected: number }): ListWindow {
  const start = useRef(0);
  const counted = count > room && room > MARKER_ROWS;
  const size = Math.max(1, counted ? room - MARKER_ROWS : room);
  start.current = slideWindow({ start: start.current, size, count, selected: Math.max(0, selected) });
  return { start: start.current, end: Math.min(count, start.current + size), count, counted };
}

export function WindowedList({ window: { start, end, count, counted }, children }: { window: ListWindow; children: React.ReactNode }) {
  const theme = useTheme();
  const below = count - end;
  return (
    <>
      {counted && <Text {...theme.muted}>{start > 0 ? `↑ ${start} more` : ' '}</Text>}
      {children}
      {counted && <Text {...theme.muted}>{below > 0 ? `↓ ${below} more` : ' '}</Text>}
    </>
  );
}
