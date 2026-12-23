/** Ctrl+C for the whole application. The order is nextInterruptStep's. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from 'ink';
import { UI_DELAYS } from '@config/constants.js';
import { ESCAPE, useKeyObserver, useKeys, useSendKey } from '../keys/KeyRouter.js';
import { chord } from '../keys/keymap.js';
import { nextInterruptStep, type InterruptState } from '../keys/exitPolicy.js';

interface InterruptKeyOptions extends Omit<InterruptState, 'armed' | 'running'> {
  /** Read when the key arrives, because a turn can start without a render. */
  isRunning: () => boolean;
  clearDraft: () => void;
  interrupt: () => void;
}

/** Returns whether the next press exits. */
export function useInterruptKey({ isRunning, clearDraft, interrupt, ...state }: InterruptKeyOptions): boolean {
  const { exit } = useApp();
  const send = useSendKey();
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const disarm = useCallback(() => {
    clearTimeout(timer.current);
    setArmed(false);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useKeyObserver(press => {
    if (armed && chord(press) !== 'ctrl+c') disarm();
  });

  useKeys('app', action => {
    if (action !== 'interrupt') return false;
    const step = nextInterruptStep({ ...state, armed, running: isRunning() });
    if (step === 'exit') {
      exit();
      return true;
    }
    disarm();
    switch (step) {
      case 'back':
        send('surface', ESCAPE);
        break;
      case 'clear':
        clearDraft();
        break;
      case 'interrupt':
        interrupt();
        break;
      case 'arm':
        setArmed(true);
        timer.current = setTimeout(disarm, UI_DELAYS.CTRL_C_RESET);
    }
    return true;
  });
  return armed;
}
