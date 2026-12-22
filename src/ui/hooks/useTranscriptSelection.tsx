/**
 * Drag to select text in the conversation.
 *
 * Reporting the mouse to Ally, which the wheel needs, takes selection away from
 * the terminal. A selection here is held as positions in entries rather than on
 * the screen, so it stays on its text while the conversation scrolls or grows,
 * and can extend past what is visible.
 */

import React, { useContext, useEffect, useRef, useState } from 'react';
import { Box, renderToString, type DOMElement } from 'ink';
import { logger } from '@services/Logger.js';
import type { MouseEvent, TerminalInputStream } from '@utils/terminalInput.js';
import { CopyMarksContext, createCopyMarks } from '../contexts/CopyMarksContext.js';
import { TerminalContext, useTerminalDimensions } from '../contexts/TerminalContext.js';
import { TerminalImagesContext } from '../contexts/TerminalImagesContext.js';
import { absoluteLayout, type LayoutNode } from '../utils/pointer.js';
import { continuesBelow, highlightSpan, parseRendered, selectedText, wordAt,
  type RenderedText, type RowRange, type Span } from '../utils/textSelection.js';

/** Null when the drag began where there is no conversation text. */
export type SelectionHandler = (text: string | null) => void;

/** What the viewport shows after its last layout, and how to move it. */
export interface SelectionView<T> {
  entries: readonly T[];
  /** Entries mounted in the visible part. */
  visible: readonly T[];
  nodes: ReadonlyMap<string, DOMElement>;
  /** Screen rows that belong to the transcript, counted from the top. */
  rows: number;
  /** Returns whether anything moved. */
  scroll: (delta: number) => boolean;
  /** Keep the text still while it is being selected. */
  hold: () => void;
  release: () => void;
}

interface Point {
  key: string;
  row: number;
  column: number;
}
interface Range {
  from: Point;
  to: Point;
}
interface Cell {
  row: number;
  column: number;
}
interface Drag {
  /** What the press selected: one cell, a word or a line. Missing outside the conversation. */
  origin?: Range;
  pressed: Cell;
  pointer: Cell;
  selecting: boolean;
  /** The first row scrolls only once the pointer has come back to it. */
  leftTop: boolean;
}

const MULTI_CLICK_MS = 400;
const EDGE_SCROLL_MS = 50;
const EDGE_SCROLL_MAX_ROWS = 3;
const NO_HIGHLIGHTS: ReadonlyMap<string, readonly Span[]> = new Map();

export function useTranscriptSelection<T extends { key: string }>({ input, width, renderItem, onSelect }: {
  input: TerminalInputStream | undefined;
  width: number;
  renderItem: (entry: T) => React.ReactNode;
  onSelect: SelectionHandler | undefined;
}) {
  const [highlights, setHighlights] = useState(NO_HIGHLIGHTS);
  const view = useRef<SelectionView<T> | null>(null);
  const terminal = useTerminalDimensions();
  const images = useContext(TerminalImagesContext);
  const latest = useRef({ width, renderItem, onSelect, terminal, images });
  latest.current = { width, renderItem, onSelect, terminal, images };

  const [controller] = useState(() => {
    let rendered = new WeakMap<T, { text: RenderedText; width: number; renderItem: unknown }>();
    let drag: Drag | undefined;
    let selection: { range: Range; text: string; width: number } | undefined;
    let shown = '';
    let edgeTimer: ReturnType<typeof setInterval> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let lastPress = { at: 0, count: 0, row: -1, column: -1 };

    /** An entry as it is drawn, whether or not it is on screen. Must not run during a React commit. */
    const textOf = (entry: T): RenderedText => {
      const { width, renderItem, terminal, images } = latest.current;
      const known = rendered.get(entry);
      if (known && known.width === width && known.renderItem === renderItem) return known.text;
      let text: RenderedText = { rows: [], indent: 0 };
      try {
        text = parseRendered(renderToString(
          <TerminalContext.Provider value={terminal}>
            <TerminalImagesContext.Provider value={images}>
              <CopyMarksContext.Provider value={createCopyMarks()}>
                <Box width={width} flexDirection="column">{renderItem(entry)}</Box>
              </CopyMarksContext.Provider>
            </TerminalImagesContext.Provider>
          </TerminalContext.Provider>, { columns: width }));
      } catch (error) {
        logger.warn('[SELECTION] Could not read the text of an entry:', error);
      }
      rendered.set(entry, { text, width, renderItem });
      return text;
    };

    const entryIndex = (key: string) => view.current?.entries.findIndex(entry => entry.key === key) ?? -1;

    /** The conversation cell on a screen row, or the nearest one when `clamp` is set. */
    const pointAt = ({ row, column }: Cell, clamp: boolean): Point | undefined => {
      const current = view.current;
      if (!current || (!clamp && (row < 0 || row >= current.rows))) return undefined;
      const target = Math.max(0, Math.min(row, current.rows - 1));
      // Below the conversation, take the rest of its last row.
      const across = row > target ? Infinity : column;
      let nearest: Point | undefined;
      for (const entry of current.visible) {
        const node = current.nodes.get(entry.key);
        const box = node && absoluteLayout(node as LayoutNode);
        if (!box || box.height < 1) continue;
        if (target < box.top) return clamp ? nearest ?? { key: entry.key, row: 0, column: 0 } : undefined;
        if (target < box.top + box.height) return { key: entry.key, row: target - box.top, column: Math.max(0, across - box.left) };
        nearest = { key: entry.key, row: box.height - 1, column: Infinity };
      }
      return clamp ? nearest : undefined;
    };

    const isBefore = (a: Point, b: Point) => {
      const order = entryIndex(a.key) - entryIndex(b.key) || a.row - b.row || a.column - b.column;
      return order < 0;
    };
    const extend = (origin: Range, focus: Point): Range => ({
      from: isBefore(focus, origin.from) ? focus : origin.from,
      to: isBefore(origin.to, focus) ? focus : origin.to,
    });

    /** Every row of a range, or undefined once one of its ends is gone. */
    const rowsOf = ({ from, to }: Range): { key: string; range: RowRange }[] | undefined => {
      const first = entryIndex(from.key);
      const last = entryIndex(to.key);
      if (first < 0 || last < 0) return undefined;
      return view.current!.entries.slice(first, last + 1).flatMap((entry, offset) => {
        const text = textOf(entry);
        const start = offset === 0 ? from.row : 0;
        const end = first + offset === last ? Math.min(to.row, text.rows.length - 1) : text.rows.length - 1;
        return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => {
          const row = start + index;
          return { key: entry.key, range: { text, row,
            from: offset === 0 && row === from.row ? from.column : 0,
            to: first + offset === last && row === to.row ? to.column : Infinity } };
        });
      });
    };

    const show = (next: ReadonlyMap<string, readonly Span[]>) => {
      const signature = next.size ? JSON.stringify([...next]) : '';
      if (signature === shown) return;
      shown = signature;
      setHighlights(next);
    };
    const clear = () => {
      selection = undefined;
      show(NO_HIGHLIGHTS);
    };
    const select = (range: Range) => {
      const rows = rowsOf(range);
      if (!rows) return clear();
      selection = { range, text: selectedText(rows.map(row => row.range)), width: latest.current.width };
      const next = new Map<string, Span[]>();
      for (const { key, range: row } of rows) {
        const span = highlightSpan(row);
        if (!span) continue;
        const spans = next.get(key);
        if (spans) spans.push(span);
        else next.set(key, [span]);
      }
      show(next);
    };
    const follow = () => {
      if (!drag?.selecting || !drag.origin) return;
      const moved = drag.pointer.row !== drag.pressed.row || drag.pointer.column !== drag.pressed.column;
      const focus = moved ? pointAt(drag.pointer, true) : undefined;
      select(focus ? extend(drag.origin, focus) : drag.origin);
    };

    const stopEdge = () => {
      clearInterval(edgeTimer);
      edgeTimer = undefined;
    };
    const edgeDelta = () => {
      const current = view.current;
      if (!drag?.selecting || !drag.origin || !current) return 0;
      if (drag.pointer.row <= 0) return drag.leftTop ? -1 : 0;
      return Math.max(0, Math.min(EDGE_SCROLL_MAX_ROWS, drag.pointer.row - current.rows + 1));
    };
    /** Holding the pointer at an edge reports nothing, so keep scrolling until it leaves or there is no more. */
    const watchEdge = () => {
      if (!edgeDelta()) return stopEdge();
      edgeTimer ??= setInterval(() => {
        const delta = edgeDelta();
        if (!delta || !view.current?.scroll(delta)) stopEdge();
      }, EDGE_SCROLL_MS);
    };

    const wordRange = (point: Point): Range | undefined => {
      const entry = view.current?.entries[entryIndex(point.key)];
      const word = entry && wordAt(textOf(entry).rows[point.row] ?? [], point.column);
      return word && { from: { ...point, column: word.from }, to: { ...point, column: word.to } };
    };
    const lineRange = (point: Point): Range | undefined => {
      const entry = view.current?.entries[entryIndex(point.key)];
      if (!entry) return undefined;
      const text = textOf(entry);
      let start = point.row;
      let end = point.row;
      while (start > 0 && continuesBelow(text, start - 1)) start--;
      while (continuesBelow(text, end)) end++;
      return { from: { ...point, row: start, column: 0 }, to: { ...point, row: end, column: Infinity } };
    };

    const press = (event: MouseEvent, cell: Cell) => {
      stopEdge();
      view.current?.release();
      clear();
      drag = undefined;
      if (event.button !== 'left') return;
      const now = performance.now();
      const repeated = now - lastPress.at < MULTI_CLICK_MS && cell.row === lastPress.row && cell.column === lastPress.column;
      lastPress = { at: now, count: repeated ? lastPress.count + 1 : 1, ...cell };
      const point = pointAt(cell, false);
      const multiple = point && lastPress.count > 1 ? (lastPress.count % 2 ? lineRange : wordRange)(point) : undefined;
      drag = {
        origin: multiple ?? (point && { from: point, to: point }),
        pressed: cell, pointer: cell, selecting: multiple !== undefined, leftTop: cell.row > 0,
      };
      if (multiple) follow();
    };

    const handle = (event: MouseEvent) => {
      const cell = { row: event.row - 1, column: event.column - 1 };
      if (event.kind === 'press') return press(event, cell);
      if (!drag || event.kind === 'wheel') return;
      drag.pointer = cell;
      if (cell.row > 0) drag.leftTop = true;
      if (!drag.selecting && (cell.row !== drag.pressed.row || cell.column !== drag.pressed.column)) {
        drag.selecting = true;
        if (drag.origin) view.current?.hold();
      }
      if (event.kind === 'drag') {
        // A quick drag reports every cell it crosses; only the last one matters.
        scheduleRefresh();
        watchEdge();
        return;
      }
      const { selecting, origin } = drag;
      follow();
      drag = undefined;
      stopEdge();
      view.current?.release();
      if (!selecting) return;
      if (!origin) latest.current.onSelect?.(null);
      else if (selection?.text) latest.current.onSelect?.(selection.text);
      else clear();
    };

    /** The conversation changed under a selection. Keep it only if its text is still the same. */
    const refresh = () => {
      refreshTimer = undefined;
      if (drag?.selecting) return follow();
      if (!selection) return;
      const { range, text, width } = selection;
      if (width !== latest.current.width) return clear();
      select(range);
      if ((selection as typeof selection | undefined)?.text !== text) clear();
    };
    const scheduleRefresh = () => {
      refreshTimer ??= setTimeout(refresh, 0);
    };
    return {
      handle,
      clear,
      /** Call after every layout. Entries cannot be rendered inside React's commit, so the work waits. */
      afterLayout: () => {
        if (selection || drag?.selecting) scheduleRefresh();
      },
      dispose: () => {
        stopEdge();
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
        drag = undefined;
        rendered = new WeakMap();
      },
    };
  });

  useEffect(() => {
    if (!input) return;
    const unsubscribe = input.onMouse(controller.handle);
    return () => {
      unsubscribe();
      controller.dispose();
    };
  }, [input, controller]);

  return { highlights, view, clear: controller.clear, afterLayout: controller.afterLayout };
}
