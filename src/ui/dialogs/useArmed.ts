/**
 * Keep keys that were meant for something else from answering a request.
 *
 * A request that comes to the front takes answers only after a pause in typing,
 * or after a key that can only be meant for it. Until then text goes on to
 * where the user was typing. One that the user brought to the front takes them
 * at once.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useKeyGuard, useSendKey } from '../keys/KeyRouter.js';
import type { Action, Scope } from '../keys/keymap.js';

export const ARMING_PAUSE_MS = 500;

const DELIBERATE: ReadonlySet<Action<'request'> | undefined> = new Set(['up', 'down', 'next', 'previous']);

export interface Arming {
  armed: boolean;
  /** The user asks for another request, which comes to the front next. */
  bringForward(): void;
}

export function useArmed(requestId: string | undefined, behind: Extract<Scope, 'surface' | 'composer'>): Arming {
  const [front, setFront] = useState({ requestId, armed: false, asked: false });
  // During the render that brings a request forward, so that no key finds the
  // request before it still armed.
  if (front.requestId !== requestId) setFront({ requestId, armed: front.asked, asked: false });
  const armed = front.requestId === requestId && front.armed;
  const send = useSendKey();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const arm = useCallback(() => {
    clearTimeout(timer.current);
    setFront(current => current.requestId === requestId ? { ...current, armed: true } : current);
  }, [requestId]);
  const armAfterPause = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(arm, ARMING_PAUSE_MS);
  }, [arm]);
  useEffect(() => {
    if (requestId === undefined) return undefined;
    armAfterPause();
    return () => clearTimeout(timer.current);
  }, [requestId, armAfterPause]);

  useKeyGuard('request', (action, press) => {
    if (DELIBERATE.has(action)) {
      arm();
      return false;
    }
    armAfterPause();
    const { key } = press;
    if (key.return || key.escape) return true;
    // Scrolling, interrupting and showing details do not answer anything.
    if (key.pageUp || key.pageDown || key.ctrl || key.meta) return false;
    send(behind, press);
    return true;
  }, requestId !== undefined && !armed);

  const bringForward = useCallback(() => setFront(current => ({ ...current, asked: true })), []);
  return { armed, bringForward };
}
