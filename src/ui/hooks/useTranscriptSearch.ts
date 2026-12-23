/**
 * Find text in the conversation as it is drawn. Entries are read newest first
 * and in slices, because reading one means laying it out.
 */
import { useEffect, useRef, useState } from 'react';
import { stripAnsi } from '@utils/terminalText.js';
import { findOccurrences, firstRowSpan, type Span } from '../utils/textSelection.js';
import type { TextOf } from './useRenderedEntries.js';

export interface Match {
  query: string;
  /** The entry it is in. */
  key: string;
  /** Which occurrence it is there, counted from the top, whatever the width. */
  nth: number;
  /** Where it is drawn, one span for each row it takes. */
  spans: readonly Span[];
  /** Rows of the entry. */
  rows: number;
}

const NO_MATCHES: readonly Match[] = [];
/** How long one slice may hold up the terminal. */
const SLICE_MS = 12;

/** Markup is gone once text is drawn, so only letters and numbers can tell which entries are worth laying out. */
const significant = (text: string): string => stripAnsi(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export const sameMatch = (a: Match, b: Match): boolean =>
  a.query === b.query && a.key === b.key && a.nth === b.nth;

function matchesIn<T extends { key: string }>(entry: T, query: string, searchableText: (entry: T) => string, textOf: TextOf<T>): Match[] {
  const wanted = significant(query);
  const source = significant(searchableText(entry));
  if (wanted && !source.includes(wanted)) return [];
  const text = textOf(entry);
  const found = findOccurrences(text, query).map((spans, nth) => ({ query, key: entry.key, nth, spans, rows: text.rows.length }));
  if (found.length || !wanted) return found.reverse();
  // It is in what the row stands for, such as a file of a closed group. The row is what there is to go to.
  const title = firstRowSpan(text);
  return title ? [{ query, key: entry.key, nth: 0, spans: [title], rows: text.rows.length }] : [];
}

/** Every occurrence of the query, the newest first. Null means that nothing is being looked for. */
export function useTranscriptSearch<T extends { key: string }>(
  query: string | null, entries: readonly T[], searchableText: (entry: T) => string, textOf: TextOf<T>, layout: unknown,
): readonly Match[] {
  const [matches, setMatches] = useState(NO_MATCHES);
  const shownQuery = useRef<string | null>(null);
  useEffect(() => {
    if (!query) {
      shownQuery.current = query;
      setMatches(NO_MATCHES);
      return undefined;
    }
    const found: Match[] = [];
    let next = entries.length - 1;
    let timer: ReturnType<typeof setTimeout>;
    const slice = () => {
      const until = performance.now() + SLICE_MS;
      while (next >= 0 && performance.now() < until) found.push(...matchesIn(entries[next--]!, query, searchableText, textOf));
      // What was found before stays until all of it has been looked at again.
      if (next < 0 || shownQuery.current !== query) setMatches([...found]);
      if (next < 0) shownQuery.current = query;
      else timer = setTimeout(slice, 0);
    };
    timer = setTimeout(slice, 0);
    return () => clearTimeout(timer);
  }, [query, entries, searchableText, textOf, layout]);
  return matches;
}
