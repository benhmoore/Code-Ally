import { createContext, useContext, useLayoutEffect } from 'react';

/** Asks the transcript to measure its entries again. */
export const EntryResizeContext = createContext<() => void>(() => undefined);

/**
 * Report a height that appears or changes without the transcript rendering, such
 * as from state held inside an entry. Without this it scrolls by the old height.
 */
export function useEntryResize(height: number): void {
  const resized = useContext(EntryResizeContext);
  useLayoutEffect(() => resized(), [height, resized]);
}
