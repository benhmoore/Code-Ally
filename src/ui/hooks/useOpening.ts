/** How a session opens: with a surface or at the prompt, and when it is ready to be typed in. */
import { useEffect, useRef } from 'react';
import type { SurfaceRequest } from '@shared/surface.js';

interface OpeningOptions {
  /** Opened first, if anything, which can become known only after a while. The same object every time. */
  surface: SurfaceRequest | undefined;
  /** Something covers the prompt. */
  isCovered: boolean;
  /** Everything the prompt needs is there. */
  isLoaded: boolean;
  open: (surface: SurfaceRequest) => void;
  /** Called once. Whoever waits for it types a prompt next. */
  onReady?: () => void;
}

export function useOpening({ surface, isCovered, isLoaded, open, onReady }: OpeningOptions): void {
  const opened = useRef(false);
  const ready = useRef(false);
  // Before the effect that opens the surface, so that it is not taken for closed
  // while it is still to be drawn.
  useEffect(() => {
    if (ready.current || !isLoaded || (surface && (!opened.current || isCovered))) return;
    ready.current = true;
    onReady?.();
  }, [isLoaded, surface, isCovered, onReady]);
  useEffect(() => {
    if (!surface) return;
    open(surface);
    opened.current = true;
  }, [surface, open]);
}
