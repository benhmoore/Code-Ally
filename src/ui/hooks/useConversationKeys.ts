/** The keys around the prompt that are about the conversation in view, not about the text. */
import { useKeyGuard } from '../keys/KeyRouter.js';
import { usePressAgain } from './usePressAgain.js';

interface ConversationKeysOptions {
  isRunning: () => boolean;
  interrupt: () => void;
  /** Leave the conversation of an agent, whatever it is doing. Undefined in the main one. */
  leave?: () => void;
  /** Escape twice. Undefined when there is nothing to go back to. */
  rewind?: () => void;
  background: () => void;
  /** Take back the last queued message. */
  recall: () => void;
}

/** Returns whether the next Escape rewinds. */
export function useConversationKeys({ isRunning, interrupt, leave, rewind, background, recall }: ConversationKeysOptions): boolean {
  const { armed, arm, disarm } = usePressAgain('esc');

  const escape = (): void => {
    if (leave) leave();
    else if (isRunning()) interrupt();
    else if (armed) {
      disarm();
      rewind?.();
    } else if (rewind) arm();
  };

  useKeyGuard('composer', action => {
    switch (action) {
      case 'interrupt': escape(); return true;
      case 'background': background(); return true;
      case 'recall': recall(); return true;
      default: return false;
    }
  });
  return armed;
}
