/** The keys around the prompt that are about the conversation in view, not about the text. */
import { useState } from 'react';
import type { PendingConversationInput } from '@services/ConversationInputQueue.js';
import { useKeyGuard, useKeys } from '../keys/KeyRouter.js';
import { usePressAgain } from './usePressAgain.js';

interface ConversationKeysOptions {
  isRunning: () => boolean;
  interrupt: () => void;
  /** Leave the conversation of an agent, whatever it is doing. Undefined in the main one. */
  leave?: () => void;
  /** Escape twice. Undefined when there is nothing to go back to. */
  rewind?: () => void;
  background: () => void;
  /** Only available from an empty prompt. */
  pending: readonly PendingConversationInput[];
  recall: (id: string) => void;
  cancel: (id: string) => void;
}

export function useConversationKeys({ isRunning, interrupt, leave, rewind, background, pending, recall, cancel }: ConversationKeysOptions) {
  // A message may start while the user is browsing. Never transfer selection to its neighbour.
  const [id, select] = useState<string>();
  const index = id ? pending.findIndex(input => input.id === id) : -1;
  const selected = pending[index];
  if (id && !selected) select(undefined);
  const { armed, arm, disarm } = usePressAgain('esc');

  const escape = (): void => {
    if (leave) leave();
    else if (isRunning()) interrupt();
    else if (armed) {
      disarm();
      rewind?.();
    } else if (rewind) arm();
  };

  useKeys('queued', action => {
    if (!selected) return false;
    switch (action) {
      case 'up':
        select(pending[index - 1]?.id);
        return index > 0; // Continue into prompt history beyond the oldest message.
      case 'down': select(pending[index + 1]?.id); return true;
      case 'cancel': cancel(selected.id); break;
      case 'edit': recall(selected.id); break;
      case 'leave': break;
      default: select(undefined); return false;
    }
    select(undefined);
    return true;
  }, !!selected);

  useKeyGuard('composer', action => {
    switch (action) {
      case 'up':
        if (selected || !pending.length) return false;
        select(pending.at(-1)?.id);
        return true;
      case 'interrupt': escape(); return true;
      case 'background': background(); return true;
      case 'recall': {
        const last = pending.at(-1);
        if (last) recall(last.id);
        return true;
      }
      default: return false;
    }
  });
  return { rewindArmed: armed, selected };
}
