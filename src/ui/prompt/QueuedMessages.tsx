/** Messages that wait for their turn, above the prompt. */
import React from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import type { PendingConversationInput } from '@services/ConversationInputQueue.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { plural, joined } from '@utils/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';

const GAP = 2;

export function QueuedMessages({ inputs, promptEmpty, selectedId }: {
  inputs: readonly PendingConversationInput[];
  /** Taking one back needs room for it, and Enter is about what is written. */
  promptEmpty: boolean;
  selectedId?: string;
}) {
  const theme = useTheme();
  const rows = useTerminalRows();
  const width = useInnerWidth() - 2;
  if (!inputs.length) return null;
  const { status } = inputs[0]!;
  const index = inputs.findIndex(input => input.id === selectedId);
  const compact = width < 48;
  const state = index >= 0 ? `${index + 1}/${inputs.length}` : status === 'not_sent' ? `${plural(inputs.length, 'message')} not sent`
    : compact && promptEmpty && status === 'paused' ? `${inputs.length} paused`
    : joined(plural(inputs.length, 'queued message'), status === 'paused' && 'paused');
  const size = rows >= 30 ? 4 : rows >= 16 ? 2 : 0;
  const start = Math.max(0, index + 1 - size);
  const more = inputs.length - start - size;
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box columnGap={GAP}>
        <Box flexShrink={0}><Text {...(status ? theme.warning : theme.muted)}>{state}</Text></Box>
        {promptEmpty && <AmbientHints width={width - visibleLength(state) - GAP} hints={index >= 0 ? [
          hint('queued', 'cancel', compact ? 'drop' : undefined),
          hint('queued', 'edit'),
          hint('queued', ['up', 'down']),
          hint('queued', 'leave', compact ? '' : undefined),
        ] : [
          ...(status === 'paused' ? [hint('composer', 'send', 'sends')] : []),
          hint('composer', 'up', 'select'),
          hint('composer', 'recall', 'edits the last'),
        ]}/>}
      </Box>
      {inputs.slice(start, start + size).map(({ id, text }) => (
        <Text key={id} {...(id === selectedId ? theme.accent : theme.muted)} wrap="truncate-end">
          {id === selectedId ? GLYPHS.selected : GLYPHS.child} {text.replace(/\s+/g, ' ')}
        </Text>
      ))}
      {size > 0 && inputs.length > size && <Text {...theme.muted}>
        {'  '}{joined(start > 0 && `↑ ${start} more`, more > 0 && `↓ ${more} more`)}
      </Text>}
    </Box>
  );
}
