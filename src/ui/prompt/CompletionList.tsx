/** The suggestions below the prompt. */
import React, { useRef } from 'react';
import { Box, Text } from 'ink';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { completionEffect } from '../utils/completionUtils.js';
import { slideWindow } from '../utils/layout.js';
import type { CompletionMenu } from './useCompletions.js';

/** The prompt, the footer and the end of the conversation stay in view. */
const ROWS_AROUND = 10;

/** What Enter does, in a word. */
const ENTER = { send: 'send as typed', run: 'run', insert: 'accept' } as const;

export function CompletionList({ items, index: selectedIndex, chosen, maxHeight = 8 }: Pick<CompletionMenu, 'items' | 'index' | 'chosen'> & {
  /** Suggestions shown at once. */
  maxHeight?: number;
}) {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const width = useInnerWidth();
  const start = useRef(0);
  const selected = items[selectedIndex];
  if (!selected) return null;

  const hints = [
    hint('completion', 'accept', ENTER[completionEffect(selected, 'enter', chosen)]),
    hint('completion', 'complete'),
    hint('completion', ['up', 'down']),
    hint('completion', 'dismiss'),
  ];

  // Keep the editor and selected completion together in short or narrow windows.
  if (terminalRows < 18 || width < 54) {
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Text wrap="truncate-end" {...theme.focus}>
          {GLYPHS.selected} {selectedIndex + 1}/{items.length} {selected.label ?? selected.value}
        </Text>
        {terminalRows >= 10 && (
          <KeyHints inline dimmed hints={hints} width={width - 1}/>
        )}
      </Box>
    );
  }

  const size = Math.max(1, Math.min(maxHeight, terminalRows - ROWS_AROUND));
  start.current = slideWindow({ start: start.current, size, count: items.length, selected: selectedIndex });
  const above = start.current;
  const below = items.length - above - size;

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
      <Text {...theme.muted}>{plural(items.length, 'suggestion')}</Text>
      {above > 0 && <Text {...theme.muted}>  ↑ {above} more</Text>}
      {items.slice(above, above + size).map((completion, offset) => {
        const isSelected = above + offset === selectedIndex;
        const detail = [completion.description, completion.currentValue && `(${completion.currentValue})`].filter(Boolean).join(' ');
        return (
          <Box key={above + offset} paddingLeft={1}>
            <Text {...theme.focus}>{isSelected ? GLYPHS.selected : ' '} </Text>
            <Box width="30%">
              <Text {...(completion.destructive ? theme.danger : isSelected ? theme.focus : undefined)} bold={isSelected} wrap="truncate">
                {completion.label ?? completion.value}
              </Text>
            </Box>
            {detail && (
              <Box marginLeft={2} flexGrow={1}>
                <Text {...(isSelected ? undefined : theme.muted)} wrap="truncate">{detail}</Text>
              </Box>
            )}
          </Box>
        );
      })}
      {below > 0 && <Text {...theme.muted}>  ↓ {below} more</Text>}
      <KeyHints hints={hints} width={width - 1}/>
    </Box>
  );
}
