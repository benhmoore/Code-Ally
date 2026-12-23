import { useEffect, useReducer } from 'react';

/** Whole seconds until a time, counted down as they pass. */
export function useSecondsLeft(until: number | undefined): number | undefined {
  const [ticks, tick] = useReducer((count: number) => count + 1, 0);
  const left = until === undefined ? undefined : Math.max(0, Math.ceil((until - Date.now()) / 1000));
  useEffect(() => {
    if (until === undefined || !left) return undefined;
    // At the moment the number changes, however late the last one was drawn. That can be past, and
    // Node prints a warning over the screen for a negative time.
    const timer = setTimeout(tick, Math.max(0, until - (left - 1) * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [until, left, ticks]);
  return left;
}
