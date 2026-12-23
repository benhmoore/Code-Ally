/** Text shared by lists and previews. */
import { truncateAnsiToWidth, wrapAnsiText } from '@utils/terminalText.js';
import { GLYPHS } from '../theme/glyphs.js';

export function formatDiffStats({ additions, deletions }: { additions: number; deletions: number }): string {
  return [additions > 0 && `${GLYPHS.added}${additions}`, deletions > 0 && `${GLYPHS.removed}${deletions}`]
    .filter(Boolean).join(' ') || 'no changes';
}

/** Text on one line, or on as many as there is room for, with an ellipsis if there is more. */
export function selectorText(value: string, width: number, lines = 1): string {
  const wide = Math.max(1, width);
  const text = value.replace(/\s+/g, ' ').trim();
  const rows = lines > 1 ? wrapAnsiText(text, wide) : [text];
  return [...rows.slice(0, lines - 1), truncateAnsiToWidth(rows.slice(lines - 1).join(' '), wide)].filter(Boolean).join('\n');
}
