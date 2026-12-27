/**
 * The one shell of everything that covers the composer: pages, permission
 * requests, plans and questions.
 *
 * From top to bottom: a divider, the title row, the head, the body, the
 * choices, the status and the hints. Only the body scrolls. The shell shares
 * out the rows, scrolls what does not fit and says so. What is shown in it
 * draws no margins, dividers or hints of its own.
 */
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { joined, SEPARATOR, type Facts } from '@utils/format.js';
import { visibleLength } from '@utils/terminalText.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { SurfaceViewportContext } from '../contexts/SurfaceViewportContext.js';
import { fitHints, hint, KeyHints, type Hint } from '../keys/KeyHints.js';
import { RULE } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { KeyScope, useKeyObserver, useKeys, useKeyScope, useWheel } from '../keys/KeyRouter.js';
import { fitFacts, selectorText } from '../utils/formatters.js';
import { surfaceFrame } from '../utils/layout.js';
import { anchorAt, rowOf, topIn, type ScrollAnchor } from '../utils/scrollAnchor.js';

import { ProgressIndicator } from './ProgressIndicator.js';
export interface InteractiveSurfaceProps {
  indicator?: 'attention' | 'waiting';
  title: string;
  /** How the title reads, when it says more than what the surface is. */
  tone?: Role;
  /** Beside the title. */
  meta?: Facts;
  /** Stays above the body: what this is about, and what it does. */
  head?: React.ReactNode;
  /** The row right above the body, which can say what is hidden once the body is scrolled. */
  heading?: (scrolled: boolean) => React.ReactNode;
  /** The body. */
  children?: React.ReactNode;
  /** Stays below the body: what there is to choose. */
  choices?: React.ReactNode;
  /** What is going on, or why it did not happen. */
  status?: React.ReactNode;
  hints: readonly Hint[];
  /** The keys do nothing yet. */
  dimmed?: boolean;
}

interface Layout {
  /** Rows there are for the body. It may grow to these, whatever it has now. */
  free: number;
  /** Rows of it that are drawn. */
  height: number;
  /** Rows the body has. */
  content: number;
  offset: number;
  /** A cursor or a selection in the body has the arrow keys, and is kept in view. */
  tracked: boolean;
}

/** The title and what is beside it. They take a second row only for the sake of the title or the most important fact. */
function titleRows(text: string, meta: Facts, width: number, rows: number): { title: string; meta?: string }[] {
  const title = text.replace(/\s+/g, ' ').trim();
  const beside = (name: string) => fitFacts(meta, width - (name ? visibleLength(name + SEPARATOR) : 0));
  const fits = visibleLength(joined(title, meta.find(Boolean))) <= width;
  if (fits || rows === 1) return [{ title, meta: fits ? beside(title) : undefined }];
  const [first = '', second = ''] = selectorText(title, width, rows).split('\n');
  return [{ title: first }, { title: second, meta: beside(second) }].filter(row => row.title || row.meta);
}

const heightOf = (node: DOMElement | null): number => node ? measureElement(node).height : 0;

export function InteractiveSurface({ title, indicator, tone, meta = [], head, heading, children, choices, status, hints, dimmed }: InteractiveSurfaceProps) {
  const theme = useTheme();
  const scope = useKeyScope() === 'request' ? 'request' : 'surface';
  const columns = Math.max(1, useContentWidth() - 2);
  const terminalRows = useTerminalRows();
  const rows = Math.max(4, terminalRows - 2);
  const frame = surfaceFrame(terminalRows);
  const marked = indicator && visibleLength(title) + 2 <= columns && !meta.some(Boolean);
  const heads = titleRows(title, meta, columns, frame.divider ? 2 : 1);
  const above = useRef<DOMElement>(null);
  const below = useRef<DOMElement>(null);
  const body = useRef<DOMElement>(null);
  const active = useRef<{ node: DOMElement; row: number } | null>(null);
  // What the user scrolled to. It is kept while the text around it wraps differently.
  const anchor = useRef<ScrollAnchor | undefined>(undefined);
  // The frame is known, so most surfaces are right without a second pass.
  const [layout, setLayout] = useState<Layout>(() => {
    const free = Math.max(1, frame.rows(choices !== undefined) - heads.length + 1);
    return { free, height: free, content: free, offset: 0, tracked: false };
  });

  const update = useCallback(() => {
    if (!body.current) return;
    const content = heightOf(body.current);
    const free = Math.max(1, rows - heightOf(above.current) - heightOf(below.current));
    // Text that does not fit also gives up a row to say so.
    const height = content > free ? Math.max(1, free - 1) : free;
    const top = active.current ? topIn(body.current, active.current.node) : undefined;
    const kept = anchor.current && rowOf(body.current, anchor.current);
    setLayout(previous => {
      let offset = Math.min(kept ?? previous.offset, Math.max(0, content - height));
      if (top !== undefined && kept === undefined) {
        const { node, row } = active.current!;
        const [start, end] = heightOf(node) <= height ? [top, top + heightOf(node)] : [top + row, top + row + 1];
        if (start < offset) offset = start;
        if (end > offset + height) offset = end - height;
      }
      const next: Layout = { free, height, content, offset, tracked: top !== undefined };
      return (Object.keys(next) as (keyof Layout)[]).every(key => next[key] === previous[key]) ? previous : next;
    });
  }, [rows]);
  const focus = useCallback((node: DOMElement, row: number) => {
    active.current = { node, row };
    update();
  }, [update]);
  useLayoutEffect(update);

  const { free, height, content, offset, tracked } = layout;
  const scrolls = content > height;
  // Any other key follows the cursor or the selection again.
  useKeyObserver(() => { if (tracked) anchor.current = undefined; });
  // The arrows belong to whatever there is to move in.
  const arrows = !tracked && choices === undefined;
  const scrollTo = (target: number) => {
    // Everything fits, so there is nothing here for it to do.
    if (!scrolls) return false;
    anchor.current = anchorAt(body.current!, Math.max(0, Math.min(content - height, target)));
    update();
    return true;
  };
  useWheel(by => scrollTo(offset + by));
  useKeys(scope, action => {
    const target = action === 'pageUp' ? offset - height
      : action === 'pageDown' ? offset + height
      : action === 'first' ? 0
      : action === 'last' ? content
      : arrows && action === 'up' ? offset - 1
      : arrows && action === 'down' ? offset + 1
      : undefined;
    return target !== undefined && scrollTo(target);
  });
  const position = `${offset + 1}–${Math.min(content, offset + height)} of ${content}`;
  const scrollHints = fitHints([
    ...(arrows ? [hint(scope, ['up', 'down'], 'scroll')] : []),
    hint(scope, ['pageUp', 'pageDown'], arrows ? 'page' : 'scroll'),
    // A cursor or a list has its own use for them.
    ...(tracked ? [] : [hint(scope, ['first', 'last'], 'top/bottom')]),
  ], columns - position.length - SEPARATOR.length);

  const viewport = useMemo(() => ({ columns, rows: free, inputRows: Math.max(1, free - 2), focus }), [columns, free, focus]);
  return (
    <Box flexDirection="column" paddingX={1} flexShrink={0}>
      <Box ref={above} flexDirection="column" flexShrink={0}>
        {frame.divider && <Text {...theme.muted}>{RULE.repeat(columns)}</Text>}
        {heads.map(({ title, meta }, index) => (
          <Text key={index} wrap="truncate-end">
            {marked && index === 0 && <><ProgressIndicator kind={indicator}/> </>}
            <Text {...(tone && theme[tone])} bold>{title}</Text>
            {meta && <Text {...theme.muted}>{title && SEPARATOR}{meta}</Text>}
          </Text>
        ))}
        {head}
        {content > 0 && <Box flexDirection="column" marginTop={frame.gap}>{heading?.(offset > 0)}</Box>}
      </Box>
      <SurfaceViewportContext.Provider value={viewport}>
        <Box height={Math.min(height, content)} overflowY="hidden" flexDirection="column" flexShrink={0}>
          <Box ref={body} position="absolute" top={-offset} width="100%" flexDirection="column">
            <KeyScope>{children}</KeyScope>
          </Box>
        </Box>
      </SurfaceViewportContext.Provider>
      {scrolls && (
        <Box>
          <Text {...theme.muted}>{position}{scrollHints.length > 0 && SEPARATOR}</Text>
          <KeyHints dimmed hints={scrollHints}/>
        </Box>
      )}
      <Box ref={below} flexDirection="column" flexShrink={0}>
        {choices && <Box flexDirection="column" marginTop={frame.gap}><KeyScope>{choices}</KeyScope></Box>}
        {status}
        {frame.hints && <Box marginTop={frame.gap}><KeyHints dimmed={dimmed} hints={hints}/></Box>}
      </Box>
    </Box>
  );
}
