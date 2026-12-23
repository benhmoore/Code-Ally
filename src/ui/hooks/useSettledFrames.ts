import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { DOMElement } from 'ink';

/** Bound now, because a test that replaces the timers still wants to see frames. */
const afterThisEvent = setImmediate;

/**
 * Draw what an event changed once, in its final layout.
 *
 * A surface, the conversation and the footer learn from their first layout how
 * many rows there are, and then lay themselves out again. Ink draws every
 * commit it is not too soon for, so the first layout, which can be taller than
 * the terminal, would be on screen until the next frame is due.
 *
 * Goes on any element that is mounted as long as the app.
 */
export function useSettledFrames(): RefObject<DOMElement | null> {
  const element = useRef<DOMElement>(null);
  useLayoutEffect(() => {
    let root = element.current!;
    while (root.parentNode) root = root.parentNode;
    const draw = root.onRender;
    if (!draw) return;
    let due = false;
    root.onRender = () => {
      if (due) return;
      due = true;
      afterThisEvent(() => {
        due = false;
        draw();
      });
    };
    return () => { root.onRender = draw; };
  }, []);
  return element;
}
