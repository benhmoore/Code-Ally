import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { SurfaceViewportContext } from '../contexts/SurfaceViewportContext.js';
import { hint, KeyHints } from '../keys/KeyHints.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { createDivider } from '../utils/uiHelpers.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { KeyScope, useKeyObserver, useKeys, useKeyScope } from '../keys/KeyRouter.js';

export interface InteractiveSurfaceProps {
  /** Omit only when a multi-step workflow renders its own step title. */
  title?: string;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** How the title reads, when it says more than what the surface is. */
  tone?: Role;
  /** Extra text shown on the title row, aligned after the title. */
  meta?: React.ReactNode;
  /** Keep wizard editors and choices visible within the terminal height. */
  scrollable?: boolean;
  /** Omit the decorative divider on very short surfaces. */
  hideDivider?: boolean;
}

const SCROLL_HINTS = [hint('surface', ['pageUp', 'pageDown'])];

/**
 * The single visual shell for modal and selector states.
 *
 * Invariants:
 * - no border or minimum height;
 * - one horizontal boundary at the top;
 * - one title row, owned either here or by a multi-step workflow;
 * - workflow-specific content owns no duplicate outer padding or divider;
 * - hints are rendered once, through `footer`.
 */
export const InteractiveSurface: React.FC<InteractiveSurfaceProps> = ({
  title,
  description,
  children,
  footer,
  tone,
  meta,
  scrollable = false,
  hideDivider = false,
}) => {
  const columns = Math.max(1, useContentWidth() - 2);
  const theme = useTheme();
  const titleStyle = { ...(tone && theme[tone]), bold: true };
  const rows = Math.max(4, useTerminalRows() - 2);
  const heading = useRef<DOMElement>(null);
  const ending = useRef<DOMElement>(null);
  const body = useRef<DOMElement>(null);
  const manualScroll = useRef(false);
  const active = useRef<{ node: DOMElement; row: number } | null>(null);
  // Most surfaces are a divider, a title and a footer around the body. Starting there spares them a second pass.
  const [layout, setLayout] = useState({ height: Math.max(1, rows - 4), offset: 0, content: rows });
  const update = useCallback(() => {
    const headerRows = heading.current ? measureElement(heading.current).height : 0;
    const footerRows = ending.current ? measureElement(ending.current).height : 0;
    const height = Math.max(1, rows - headerRows - footerRows);
    const contentRows = body.current ? measureElement(body.current).height : 0;
    const focusHeight = active.current?.node ? measureElement(active.current.node).height : 1;
    let top = 0;
    let node = active.current?.node;
    while (node && node !== body.current) {
      top += node.yogaNode?.getComputedTop() ?? 0;
      node = node.parentNode;
    }
    const focusRow = top + (active.current?.row ?? 0);
    setLayout(previous => {
      let offset = Math.min(previous.offset, Math.max(0, contentRows - height));
      if (node === body.current && !manualScroll.current) {
        const start = focusHeight <= height ? top : focusRow;
        const end = focusHeight <= height ? top + focusHeight : focusRow + 1;
        if (start < offset) offset = start;
        if (end > offset + height) offset = end - height;
      }
      return previous.height === height && previous.offset === offset && previous.content === contentRows ? previous : { height, offset, content: contentRows };
    });
  }, [rows]);
  const focus = useCallback((node: DOMElement, row: number) => {
    active.current = { node, row };
    update();
  }, [update]);
  useLayoutEffect(update);
  // Any other key follows the focused row again.
  useKeyObserver(({ key }) => { manualScroll.current = key.pageUp || key.pageDown; });
  useKeys(useKeyScope(), (_action, { key }) => {
    const { height, content } = layout;
    if (content <= height) return false;
    // Without a cursor or a selection to follow, every movement key scrolls.
    const rows = key.pageUp ? -height : key.pageDown ? height
      : active.current ? 0
      : key.upArrow ? -1 : key.downArrow ? 1 : key.home ? -content : key.end ? content : 0;
    if (!rows) return false;
    setLayout(previous => ({ ...previous,
      offset: Math.max(0, Math.min(previous.content - previous.height, previous.offset + rows)) }));
    return true;
  }, scrollable);
  const viewport = useMemo(() => ({ columns, rows: layout.height, inputRows: Math.max(1, layout.height - 2), focus }), [columns, layout.height, focus]);

  if (!scrollable) return (
    <Box flexDirection="column" paddingX={1}>
      {!hideDivider && <Text dimColor>{createDivider(columns)}</Text>}
      {title && <Text wrap="truncate-end"><Text {...titleStyle}>{title}</Text>{meta && <Text dimColor> · {meta}</Text>}</Text>}
      {description && <Text dimColor>{description}</Text>}
      <Box flexDirection="column" marginTop={description ? 1 : 0}><KeyScope>{children}</KeyScope></Box>
      {footer}
    </Box>
  );
  return (
    <Box flexDirection="column" paddingX={1} flexShrink={0}>
      <Box ref={heading} flexDirection="column" flexShrink={0}>
      {!hideDivider && <Text dimColor>{createDivider(columns)}</Text>}
      {title && (
        <Text wrap="truncate-end">
          <Text {...titleStyle}>{title}</Text>
          {meta && <Text dimColor> · {meta}</Text>}
        </Text>
      )}
      {description && <Text dimColor>{description}</Text>}
      </Box>
      <SurfaceViewportContext.Provider value={viewport}>
        <Box height={Math.min(layout.height, layout.content)} maxHeight={layout.height} overflowY="hidden" flexDirection="column" flexShrink={0}>
          <Box ref={body} position="absolute" top={-layout.offset} width="100%" flexDirection="column">
            <KeyScope>{children}</KeyScope>
          </Box>
        </Box>
      </SurfaceViewportContext.Provider>
      <Box ref={ending} flexDirection="column" flexShrink={0}>
        {layout.content > layout.height && <KeyHints inline dimmed hints={SCROLL_HINTS}/>}
        {footer}
      </Box>
    </Box>
  );
};
