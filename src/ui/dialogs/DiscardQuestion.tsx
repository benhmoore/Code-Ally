/** Asked in place of a request before leaving it would lose what was entered. */
import React from 'react';
import { Text } from 'ink';
import { InteractiveSurface } from '../components/InteractiveSurface.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { footerHints } from '../keys/KeyHints.js';
import { useKeys } from '../keys/KeyRouter.js';
import { surfaceFrame } from '../utils/layout.js';
import { RequestChoices, useRequestChoices } from './RequestChoices.js';

export function DiscardQuestion({ effect, verb, onStay, onDiscard }: {
  /** What leaving means to the agent that asked. */
  effect: string;
  verb: string;
  onStay: () => void;
  onDiscard: () => void;
}) {
  const choices = useRequestChoices(
    [{ id: 'stay', label: 'Cancel', verb: 'cancel' }, { id: 'discard', label: verb, verb: verb.toLowerCase(), danger: true }],
    id => (id === 'discard' ? onDiscard : onStay)(),
    onStay,
  );
  useKeys('request', choices.handle);
  return (
    <InteractiveSurface
      title="Discard what you entered?"
      head={<Text wrap="truncate-end">{effect}</Text>}
      choices={<RequestChoices state={choices} rows={surfaceFrame(useTerminalRows()).rows(true)}/>}
      hints={footerHints('request', { move: true, enter: choices.verb, leave: 'back' })}
    />
  );
}
