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

/** What a surface draws around its content. */
export interface SurfaceFrame {
  /** The line that sets it apart from the conversation. */
  divider: boolean;
  /** Blank rows between its parts: 1, or 0 where the rows are needed. */
  gap: 0 | 1;
  hints: boolean;
  /** Rows left for the content, if it has something below the body or not. */
  rows: (withChoices: boolean) => number;
}

/** A shorter terminal loses the blank rows first, then the divider, then the hints. */
export function surfaceFrame(terminalRows: number): SurfaceFrame {
  const divider = terminalRows >= 14;
  const gap = terminalRows >= 18 ? 1 : 0;
  const hints = terminalRows >= 8;
  // The row above for a notice and the last row of the terminal are not part of it. The title always is.
  const drawn = 1 + Number(divider) + Number(hints) + 2 * gap;
  return { divider, gap, hints, rows: withChoices => Math.max(1, terminalRows - 2 - drawn - (withChoices ? gap : 0)) };
}
