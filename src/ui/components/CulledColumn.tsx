/** Leaves out rows that cannot be on screen. Ink styles every mounted row on every frame, even clipped ones. */
import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, measureElement, type DOMElement } from 'ink';
import { useTerminalRows } from '../hooks/useTerminalRows.js';

/** True while the transcript is pinned to its newest row, so older rows can only be further up. */
export const FollowingLatest = createContext(false);

/** Rows below which nothing above can be visible, or Infinity when any row might be. */
export function useCullingDistance(): number {
  const rows = useTerminalRows();
  return useContext(FollowingLatest) ? rows : Infinity;
}

/**
 * How many leading items have at least `distance` rows after them, and their total height.
 * An unknown height counts as no rows, and nothing is left out in front of one.
 */
export function culledPrefix(heights: readonly (number | undefined)[], distance: number): { count: number; rows: number } {
  let count = heights.length;
  for (let below = 0; count > 0 && below < distance; count--) below += heights[count - 1] ?? 0;
  let rows = 0;
  for (const height of heights.slice(0, count)) {
    if (height === undefined) return { count: 0, rows: 0 };
    rows += height;
  }
  return { count, rows };
}

/** A column whose off-screen leading items are replaced by one empty box of the same height. */
export function CulledColumn<T extends object>({ items, width, render }: {
  /** Heights are remembered per object, so a changed item must be a new object. */
  items: readonly T[];
  width: number;
  render: (item: T, index: number) => React.ReactNode;
}) {
  const distance = useCullingDistance();
  // Heights hold for one width only.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const heights = useMemo(() => new WeakMap<T, number>(), [width]);
  const nodes = useRef(new Map<T, DOMElement>());
  const [, remeasured] = useState(0);
  const culled = culledPrefix(items.map(item => heights.get(item)), distance);

  useLayoutEffect(() => {
    for (const [item, node] of nodes.current) heights.set(item, measureElement(node).height);
    // Newly measured rows can put more of the column out of reach.
    if (culledPrefix(items.map(item => heights.get(item)), distance).count !== culled.count) remeasured(value => value + 1);
  }, [items, distance, culled.count, heights]);

  return (
    <Box flexDirection="column" width={width}>
      {culled.count > 0 && <Box height={culled.rows} flexShrink={0} />}
      {items.slice(culled.count).map((item, offset) => (
        <Box key={culled.count + offset} flexDirection="column" flexShrink={0} ref={node => {
          if (!node) return;
          nodes.current.set(item, node);
          return () => { nodes.current.delete(item); };
        }}>
          {render(item, culled.count + offset)}
        </Box>
      ))}
    </Box>
  );
}
