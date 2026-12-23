/** The keys around the prompt that are about the conversation in view, not about the text. */
import { useEffect, useRef } from 'react';
import { UI_DELAYS } from '@config/constants.js';
import { useKeyGuard } from '../keys/KeyRouter.js';

interface ConversationKeysOptions {
  isRunning: () => boolean;
  interrupt: () => void;
  /** Leave the conversation of an agent. Undefined in the main one. */
  leave?: () => void;
  /** Escape leaves even though something is written, because nobody is left to read it. */
  finished: boolean;
  promptEmpty: boolean;
  /** Escape twice. */
  rewind: () => void;
  background: () => void;
  /** Take back the last queued message. */
  recall: () => void;
}

export function useConversationKeys({ isRunning, interrupt, leave, finished, promptEmpty, rewind, background, recall }: ConversationKeysOptions): void {
  const escaped = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const escape = (): void => {
    if (isRunning()) interrupt();
    else if (leave) {
      if (finished || promptEmpty) leave();
    } else if (escaped.current) {
      escaped.current = false;
      rewind();
    } else {
      escaped.current = true;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { escaped.current = false; }, UI_DELAYS.ESC_RESET);
    }
  };

  useKeyGuard('composer', action => {
    switch (action) {
      case 'interrupt': escape(); return true;
      case 'background': background(); return true;
      case 'recall': recall(); return true;
      default: return false;
    }
  });
}
