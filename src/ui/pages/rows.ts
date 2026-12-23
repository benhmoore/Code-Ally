/** Which rows of a page are in view, which of them is in use, and what fits in the line of one. */
import { stripVTControlCharacters } from 'node:util';
import { SEPARATOR } from '@utils/format.js';
import { visibleLength } from '@utils/terminalText.js';
import { selectorText } from '../utils/formatters.js';
import type { Page, Row } from './page.js';

/** From this many on, a list is worth filtering and counting. */
export const FILTER_FROM = 9;

/** What there is to read beside the label of a row, the most important first. */
const factsOf = ({ current, unavailable, meta }: Row): string[] =>
  [current && 'current', unavailable, ...typeof meta === 'string' ? [meta] : meta ?? []]
    .filter(fact => typeof fact === 'string' && fact !== '')
    .map(fact => stripVTControlCharacters(fact as string));

/**
 * The line of a row. The label says which row it is, so it gives way only down
 * to two thirds of the line. Facts that do not fit beside it are left out as a
 * whole, the least important first, because half a fact can say something else.
 */
export function rowLine(row: Row, width: number): { label: string; facts: string } {
  const label = stripVTControlCharacters(row.label);
  const facts = factsOf(row);
  const taken = () => facts.length && visibleLength(facts.join(SEPARATOR)) + SEPARATOR.length;
  const wanted = Math.min(visibleLength(label), Math.ceil(width * 2 / 3));
  // One stays, if only in part.
  while (facts.length > 1 && taken() > width - wanted) facts.pop();
  const shown = selectorText(label, Math.max(wanted, width - taken()));
  return { label: shown, facts: selectorText(facts.join(SEPARATOR), Math.max(1, width - visibleLength(shown) - SEPARATOR.length)) };
}

/** Every word has to be somewhere in the row. */
export function filterRows(rows: readonly Row[], filter: string): readonly Row[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter(row => {
    const text = [row.label, ...factsOf(row), row.detail ?? ''].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** The first of these that is there and can be used. */
const usable = (rows: readonly Row[], ids: readonly (string | undefined)[]): Row | undefined =>
  ids.flatMap(id => rows.find(row => row.id === id && !row.unavailable) ?? [])[0];

export interface RowsInView {
  /** What the page lists. Typing narrows it. */
  items: readonly Row[];
  /** All of them, whatever is typed. */
  every: readonly Row[];
  /** What else can be done. It stays whatever is typed. */
  actions: readonly Row[];
  selected?: Row;
  filterable: boolean;
}

/** `chosen` is the row someone moved to. Until then it is the one the page names, or the current one. */
export function rowsInView(page: Page | undefined, filter: string, chosen?: string): RowsInView {
  if (!page || page.kind === 'form') return { items: [], every: [], actions: [], filterable: false };
  const every = page.rows ?? [];
  const { actions = [], search = undefined } = page.kind === 'list' ? page : {};
  const items = filter ? filterRows(search ?? every, filter) : every;
  const all = [...items, ...actions];
  const first = (rows: readonly Row[]) => rows.find(row => !row.unavailable);
  return {
    items, every, actions,
    // Nothing but a move leads away from what was typed.
    selected: filter ? usable(all, [chosen]) ?? first(items)
      : usable(all, [chosen, page.selected, all.find(row => row.current)?.id]) ?? first(all),
    filterable: page.kind === 'list' && (search !== undefined || every.length >= FILTER_FROM || filter !== ''),
  };
}
