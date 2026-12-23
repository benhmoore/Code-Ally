/** Text shared by lists and previews. */
import type { UndoneFile, UndoOutcome } from '@shared/index.js';
import { joined, plural, type Facts } from '@utils/format.js';
import { displayPath } from '@utils/pathUtils.js';
import { truncateAnsiToWidth, visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import { GLYPHS } from '../theme/glyphs.js';

export function formatDiffStats({ additions, deletions }: { additions: number; deletions: number }): string {
  return [additions > 0 && `${GLYPHS.added}${additions}`, deletions > 0 && `${GLYPHS.removed}${deletions}`]
    .filter(Boolean).join(' ') || 'no changes';
}

const OUTCOMES: readonly { outcome: UndoOutcome; summary: (files: string) => string }[] = [
  { outcome: 'restored', summary: files => `Restored ${files}` },
  { outcome: 'recreated', summary: files => `Created again ${files}` },
  { outcome: 'deleted', summary: files => `Deleted ${files}` },
];

/** What undoing did, one line for each thing that can become of a file. */
export const undoneSummary = (files: readonly UndoneFile[]): string[] => OUTCOMES.flatMap(({ outcome, summary }) => {
  const paths = files.filter(file => file.outcome === outcome).map(({ path }) => displayPath(path));
  return paths.length ? summary(`${plural(paths.length, 'file')}: ${paths.join(', ')}`) : [];
});

/**
 * The facts there is room for on one line. The others are left out as a whole,
 * the least important first, because half a fact can say something else. The
 * first one stays, if only in part.
 */
export function fitFacts(facts: Facts, width: number): string {
  const kept = facts.filter(fact => typeof fact === 'string' && fact !== '');
  while (kept.length > 1 && visibleLength(joined(...kept)) > width) kept.pop();
  return selectorText(joined(...kept), width);
}

/** Text on one line, or on as many as there is room for, with an ellipsis if there is more. */
export function selectorText(value: string, width: number, lines = 1): string {
  const wide = Math.max(1, width);
  const text = value.replace(/\s+/g, ' ').trim();
  const rows = lines > 1 ? wrapAnsiText(text, wide) : [text];
  return [...rows.slice(0, lines - 1), truncateAnsiToWidth(rows.slice(lines - 1).join(' '), wide)].filter(Boolean).join('\n');
}
