/** Text shared by lists and previews. */
import { truncateAnsiToWidth } from '@utils/terminalText.js';
import { GLYPHS } from '../theme/glyphs.js';

export function formatDiffStats({ additions, deletions }: { additions: number; deletions: number }): string {
  return [additions > 0 && `${GLYPHS.added}${additions}`, deletions > 0 && `${GLYPHS.removed}${deletions}`]
    .filter(Boolean).join(' ') || 'no changes';
}

/** Fit list previews to one physical terminal row, including CJK and emoji. */
export function selectorText(value: string, width: number): string {
  return truncateAnsiToWidth(value.replace(/\s+/g, ' ').trim(), Math.max(1, width));
}
