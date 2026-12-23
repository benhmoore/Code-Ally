/** Messages that wait for their turn, above the prompt. */
import React from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import type { PendingConversationInput } from '@services/ConversationInputQueue.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';

const GAP = 2;

export function QueuedMessages({ inputs, promptEmpty }: {
  inputs: readonly PendingConversationInput[];
  /** Taking one back needs room for it, and Enter is about what is written. */
  promptEmpty: boolean;
}) {
  const theme = useTheme();
  const rows = useTerminalRows();
  const width = useInnerWidth() - 2;
  if (!inputs.length) return null;
  const { status } = inputs[0]!;
  const state = status === 'not_sent' ? `${plural(inputs.length, 'message')} not sent`
    : `${plural(inputs.length, 'queued message')}${status === 'paused' ? ` ${GLYPHS.separator} paused` : ''}`;
  const size = rows >= 30 ? 4 : rows >= 16 ? 2 : 0;
  const more = inputs.length - size;
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box columnGap={GAP}>
        <Box flexShrink={0}><Text {...(status ? theme.warning : theme.muted)}>{state}</Text></Box>
        {promptEmpty && <AmbientHints width={width - visibleLength(state) - GAP} hints={[
          ...(status === 'paused' ? [hint('composer', 'send', 'sends')] : []),
          hint('composer', 'recall', 'edits the last'),
        ]}/>}
      </Box>
      {inputs.slice(0, size).map(({ id, text }) => (
        <Text key={id} {...theme.muted} wrap="truncate-end">{GLYPHS.child} {text.replace(/\s+/g, ' ')}</Text>
      ))}
      {size > 0 && more > 0 && <Text {...theme.muted}>  ↓ {more} more</Text>}
    </Box>
  );
}
