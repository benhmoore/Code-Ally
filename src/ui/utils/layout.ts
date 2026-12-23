/** Cap live output without pre-allocating any of the returned rows. */
export function liveRegionBudget(terminalRows: number): number {
  return Math.max(3, Math.min(12, Math.floor(terminalRows * 0.35)));
}

/**
 * Where a window over a list starts. It moves only as far as needed to keep the
 * selection in view, so the rows stay put while the selection travels.
 */
export function slideWindow({ start, size, count, selected }: {
  start: number;
  size: number;
  count: number;
  selected: number;
}): number {
  const shown = Math.max(1, size);
  const kept = Math.min(Math.max(start, selected - shown + 1), selected);
  return Math.max(0, Math.min(kept, count - shown));
}
