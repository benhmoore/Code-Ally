/** Which rows of a list are in view, and which of them is in use. */
import type { Row } from './page.js';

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
