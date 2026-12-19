import React, { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import { Box, useBoxMetrics, type DOMElement, type Key } from 'ink';
import { useTerminalDimensions } from '../contexts/TerminalContext.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';
import { LAYOUT } from '@config/constants.js';

type HistoryHandler = (input: string, key: Partial<Key>, lines?: number) => boolean;
interface BottomLayoutContext {
  liveRows: number;
  historyHandler: React.MutableRefObject<HistoryHandler | null>;
  handleHistoryKey: HistoryHandler;
}
const LayoutContext = createContext<BottomLayoutContext | null>(null);
export const useBottomLayout = () => useContext(LayoutContext);

/** Reserve the measured interaction region first. Yoga clips the oldest
 * transcript rows when the remaining space fills, including on local updates. */
export function BottomAlignedLayout({ children, footer, historyKey, wheelInput }: {
  children: React.ReactNode;
  footer: React.ReactNode;
  historyKey: string | number;
  wheelInput?: TerminalInputStream;
}) {
  const { rows: rawRows, width } = useTerminalDimensions();
  const rows = Math.max(1, rawRows - 1); // Ink's trailing newline
  const footerRef = useRef<DOMElement>(null);
  const { height: footerHeight } = useBoxMetrics(footerRef);
  const liveRows = Math.max(0, rows - footerHeight);
  const historyHandler = useRef<HistoryHandler | null>(null);
  const handleHistoryKey = useCallback<HistoryHandler>((input, key, lines) =>
    historyHandler.current?.(input, key, lines) ?? false, []);
  React.useEffect(() => wheelInput?.onMouse(event => {
    if (event.kind === 'wheel') handleHistoryKey('', { pageUp: event.wheel === 'up', pageDown: event.wheel === 'down' }, 3);
  }), [wheelInput, handleHistoryKey]);
  const context = useMemo(() => ({ liveRows, historyHandler, handleHistoryKey }),
    [liveRows, handleHistoryKey]);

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
