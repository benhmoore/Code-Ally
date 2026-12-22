import React, { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import { Box, useBoxMetrics, type DOMElement, type Key } from 'ink';
import { useTerminalDimensions } from '../contexts/TerminalContext.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';
import type { SelectionHandler } from '../hooks/useTranscriptSelection.js';
import { LAYOUT } from '@config/constants.js';

type HistoryHandler = (input: string, key: Partial<Key>, lines?: number) => boolean;
interface BottomLayoutContext {
  liveRows: number;
  historyHandler: React.MutableRefObject<HistoryHandler | null>;
  handleHistoryKey: HistoryHandler;
  mouseInput?: TerminalInputStream;
  onSelect?: SelectionHandler;
}
const LayoutContext = createContext<BottomLayoutContext | null>(null);
export const useBottomLayout = () => useContext(LayoutContext);

/** Rows scrolled per wheel report. */
const WHEEL_ROWS = 3;
/** Ink's default paint interval. */
const FRAME_MS = 1000 / 30;

/** Reserve the measured interaction region first. Yoga clips the oldest
 * transcript rows when the remaining space fills, including on local updates. */
export function BottomAlignedLayout({ children, footer, historyKey, mouseInput, onSelect }: {
  children: React.ReactNode;
  footer: React.ReactNode;
  historyKey: string | number;
  /** Present while the terminal reports the mouse. The wheel scrolls the transcript and a drag selects its text. */
  mouseInput?: TerminalInputStream;
  onSelect?: SelectionHandler;
}) {
  const { rows: rawRows, width } = useTerminalDimensions();
  const rows = Math.max(1, rawRows - 1); // Ink's trailing newline
  const footerRef = useRef<DOMElement>(null);
  const { height: footerHeight } = useBoxMetrics(footerRef);
  const liveRows = Math.max(0, rows - footerHeight);
  const historyHandler = useRef<HistoryHandler | null>(null);
  const handleHistoryKey = useCallback<HistoryHandler>((input, key, lines) =>
    historyHandler.current?.(input, key, lines) ?? false, []);
  React.useEffect(() => {
    if (!mouseInput) return;
    let pending = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastScroll = 0;
    const unsubscribe = mouseInput.onMouse(event => {
      if (event.kind !== 'wheel') return;
      pending += event.wheel === 'up' ? -WHEEL_ROWS : WHEEL_ROWS;
      // A trackpad reports far more often than Ink paints, so add up what arrives between frames.
      timer ??= setTimeout(() => {
        const delta = pending;
        timer = undefined;
        pending = 0;
        lastScroll = performance.now();
        if (delta) handleHistoryKey('', { pageUp: delta < 0, pageDown: delta > 0 }, Math.abs(delta));
      }, Math.max(0, lastScroll + FRAME_MS - performance.now()));
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [mouseInput, handleHistoryKey]);
  const context = useMemo(() => ({ liveRows, historyHandler, handleHistoryKey, mouseInput, onSelect }),
    [liveRows, handleHistoryKey, mouseInput, onSelect]);

  return (
    <LayoutContext.Provider value={context}>
      <Box width={width} height={rows} flexDirection="column" paddingX={LAYOUT.ROOT_PADDING_X} overflow="hidden">
        <Box flexDirection="column" flexShrink={1} justifyContent="flex-end" overflow="hidden">
          <Box key={historyKey} flexDirection="column" flexShrink={0}>{children}</Box>
        </Box>
        <Box flexGrow={1} />
        <Box flexDirection="column" flexShrink={0} maxHeight={rows}
          justifyContent="flex-end" overflow="hidden">
          <Box ref={footerRef} flexDirection="column" flexShrink={0}>{footer}</Box>
        </Box>
      </Box>
    </LayoutContext.Provider>
  );
}
