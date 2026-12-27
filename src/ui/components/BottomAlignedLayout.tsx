import React, { createContext, useContext, useMemo, useRef } from 'react';
import { Box, useBoxMetrics, type DOMElement } from 'ink';
import { useTerminalDimensions } from '../contexts/TerminalContext.js';
import { useSettledFrames } from '../hooks/useSettledFrames.js';
import { useScrollFront } from '../keys/KeyRouter.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';
import type { SelectionHandler } from '../hooks/useTranscriptSelection.js';
import { LAYOUT } from '@config/constants.js';

export interface TranscriptControls {
  /** Scroll by rows, down when positive. */
  scroll: (rows: number) => void;
  /** Leave history and search, and follow new output again. */
  followLatest: () => void;
}
interface BottomLayoutContext {
  liveRows: number;
  /** The mounted transcript, for what is not a key press on it: the wheel, and sending a message. */
  transcript: React.RefObject<TranscriptControls | null>;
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
  /** Present while the terminal reports the mouse. The wheel scrolls what is under it, and a drag selects text of the transcript. */
  mouseInput?: TerminalInputStream;
  onSelect?: SelectionHandler;
}) {
  const { rows: rawRows, width } = useTerminalDimensions();
  const rows = Math.max(1, rawRows - 1); // Ink's trailing newline
  const root = useSettledFrames();
  const footerRef = useRef<DOMElement>(null);
  const { height: footerHeight } = useBoxMetrics(footerRef);
  const liveRows = Math.max(0, rows - footerHeight);
  const transcript = useRef<TranscriptControls | null>(null);
  const scrollFront = useScrollFront();
  // Read when the wheel turns, so that a change of the layout does not drop what is still to be scrolled.
  const boundary = useRef(liveRows);
  boundary.current = liveRows;
  React.useEffect(() => {
    if (!mouseInput) return;
    let pending = 0;
    let below = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastScroll = 0;
    const unsubscribe = mouseInput.onMouse(event => {
      if (event.kind !== 'wheel') return;
      pending += event.wheel === 'up' ? -WHEEL_ROWS : WHEEL_ROWS;
      below = event.row > boundary.current;
      // A trackpad reports far more often than Ink paints, so add up what arrives between frames.
      timer ??= setTimeout(() => {
        const delta = pending;
        timer = undefined;
        pending = 0;
        lastScroll = performance.now();
        if (delta && !(below && scrollFront(delta))) transcript.current?.scroll(delta);
      }, Math.max(0, lastScroll + FRAME_MS - performance.now()));
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [mouseInput, scrollFront]);
  const context = useMemo(() => ({ liveRows, transcript, mouseInput, onSelect }), [liveRows, mouseInput, onSelect]);

  return (
    <LayoutContext.Provider value={context}>
      <Box ref={root} width={width} height={rows} flexDirection="column" paddingX={LAYOUT.ROOT_PADDING_X} overflow="hidden">
        <Box flexDirection="column" flexShrink={1} justifyContent="flex-end" overflowY="hidden">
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
