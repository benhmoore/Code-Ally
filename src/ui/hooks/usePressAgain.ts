/** A key that does something only when it is pressed twice. Any other key, or a while without one, takes the first press back. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { UI_DELAYS } from '@config/constants.js';
import { useKeyObserver } from '../keys/KeyRouter.js';
import { chord } from '../keys/keymap.js';

export function usePressAgain(key: string) {
  /** The next press counts, which the footer says. */
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const disarm = useCallback(() => {
    clearTimeout(timer.current);
    setArmed(false);
  }, []);
  const arm = useCallback(() => {
    clearTimeout(timer.current);
    setArmed(true);
    timer.current = setTimeout(() => setArmed(false), UI_DELAYS.PRESS_AGAIN);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useKeyObserver(press => {
    if (armed && chord(press) !== key) disarm();
  });
  return { armed, arm, disarm };
}
