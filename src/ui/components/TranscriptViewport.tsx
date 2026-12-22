import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useBottomLayout } from './BottomAlignedLayout.js';
import { FollowingLatest } from './CulledColumn.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { stripAnsi } from '@utils/terminalText.js';

interface Anchor {
  key: string;
  /** Relative position in the entry, preserved when a new width rewraps it. */
  fraction: number;
  /** Exact position at the width it was read at, so an entry that is still growing stays put. */
  exact?: { row: number; width: number };
}

interface Props<T> {
  entries: readonly T[];
  width: number;
  renderItem: (entry: T) => React.ReactNode;
  searchableText: (entry: T) => string;
  children: React.ReactNode;
}

/** Keep only a screen of entries on either side of the reading position.
 * Measure actual Ink boxes so headings, tables and nested tools page exactly
 * like ordinary paragraphs. A null anchor follows the newest output. */
export function TranscriptViewport<T extends { key: string }>({
  entries, width, renderItem, searchableText, children,
}: Props<T>) {
  const layout = useBottomLayout();
  const rows = useTerminalRows();
  const height = Math.max(1, (layout?.liveRows ?? rows) - 1);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [match, setMatch] = useState(0);
  const matches = useMemo(() => {
    const needle = query?.toLowerCase();
    if (!needle) return [];
    return entries.flatMap(entry => {
      const text = stripAnsi(searchableText(entry)).toLowerCase();
      const index = text.indexOf(needle);
      return index < 0 ? [] : [{ key: entry.key, fraction: index / text.length }];
    }).reverse();
  }, [entries, query, searchableText]);
  const selected: Anchor | undefined = matches.length ? matches[match % matches.length] : undefined;
  const position = selected ?? anchor;
  const index = position ? entries.findIndex(entry => entry.key === position.key) : -1;
  const browsing = index >= 0;
  const center = browsing ? index : entries.length;
  // Most replies span many rows. Start small and grow only when the actual
  // entries do not cover a viewport plus one page of backward navigation.
  const [windowSize, setWindowSize] = useState(8);
  const start = Math.max(0, center - (browsing ? rows * 2 : windowSize));
  const end = Math.min(entries.length, center + rows * 2);
  const nodes = useRef(new Map<string, DOMElement>());
  const live = useRef<DOMElement>(null);
  const items = useMemo(() => entries.slice(start, end).map(entry =>
    <Box flexDirection="column" flexShrink={0} key={entry.key} ref={node => {
      if (node) nodes.current.set(entry.key, node);
      else nodes.current.delete(entry.key);
    }}>{renderItem(entry)}</Box>
  ), [entries, start, end, renderItem]);
  const [offset, setOffset] = useState(0);

  useLayoutEffect(() => {
    if (!layout) return;
    const heights = entries.slice(start, end).map(entry => {
      const node = nodes.current.get(entry.key);
      return node ? measureElement(node).height : 0;
    });
    const total = heights.reduce((sum, value) => sum + value, 0);
    if (!browsing) {
      if (start > 0 && total < rows * 2) setWindowSize(size => size * 2);
      else if (windowSize > 8 && heights.slice(-windowSize / 2).reduce((sum, h) => sum + h, 0) >= rows * 2) {
        setWindowSize(size => size / 2);
      }
    }
    const active = live.current ? measureElement(live.current).height : 0;
    const top = browsing && position
      ? heights.slice(0, index - start).reduce((sum, value) => sum + value, 0)
        + (position.exact?.width === width
          ? Math.min(position.exact.row, Math.max(0, heights[index - start]! - 1))
          : Math.floor(position.fraction * heights[index - start]! + 1e-8))
      : Math.max(0, total + active - layout.liveRows);
    if (browsing) setOffset(top);

    layout.historyHandler.current = (input, key, lines) => {
      if (key.escape && (browsing || query !== null)) {
        setQuery(null);
        setAnchor(null);
        return true;
      }
      if (key.ctrl && input === 'o') return false;
      if (key.ctrl && input === 'f') {
        setQuery('');
        setMatch(0);
        return true;
      }
      if (key.pageUp || key.pageDown) {
        if (!browsing && query === null && (key.pageDown || top === 0)) return true;
        const step = lines ?? Math.max(1, height - 1);
        const next = Math.max(0, top + (key.pageUp ? -step : step));
        setQuery(null);
        if (next >= total || (end === entries.length && next >= total - layout.liveRows && key.pageDown)) {
          setAnchor(null);
          return true;
        }
        let remaining = next;
        for (const [i, size] of heights.entries()) {
          if (remaining < size) {
            setAnchor({ key: entries[start + i]!.key, fraction: remaining / size, exact: { row: remaining, width } });
            break;
          }
          remaining -= size;
        }
        return true;
      }
      if (query !== null) {
        if (key.ctrl && input === 'c') {
          setQuery(null);
          setAnchor(null);
        } else if (key.return || key.upArrow || key.downArrow) {
          if (matches.length) setMatch(value =>
            (value + (key.shift || key.downArrow ? -1 : 1) + matches.length) % matches.length);
        } else if (key.backspace || key.delete) {
          setQuery(value => Array.from(value ?? '').slice(0, -1).join(''));
          setMatch(0);
        } else if (input && !key.ctrl && !key.meta) {
          setQuery(value => ((value ?? '') + stripAnsi(input).replace(/\p{Cc}/gu, '')).slice(0, 256));
          setMatch(0);
        }
        return true;
      }
      if (browsing && (input || key.return)) setAnchor(null);
      return false;
    };
    return () => { layout.historyHandler.current = null; };
  }, [layout, entries, start, end, browsing, position, index, query, height, matches.length, rows, windowSize, width, items, children]);

  return <Box width={width} flexDirection="column" flexShrink={0}>
    {browsing ? (
      <Box height={height} overflow="hidden" flexDirection="column">
        <Box position="absolute" top={-offset} width={width} flexDirection="column">{items}</Box>
      </Box>
    ) : (
      <FollowingLatest.Provider value={layout !== null}>
        {items}
        <Box ref={live} flexDirection="column" flexShrink={0}>{children}</Box>
      </FollowingLatest.Provider>
    )}
    {query !== null ? (
      <Text wrap="truncate-end" color="cyan">
        Find {query}▏ · {matches.length ? (match % matches.length) + 1 : 0}/{matches.length} · Enter next · Esc close
      </Text>
    ) : browsing && <Text dimColor wrap="truncate-end">PgUp/PgDn · Esc latest</Text>}
  </Box>;
}
