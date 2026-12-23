/** The suggestions below the prompt. */
import React from 'react';
import { Box, Text } from 'ink';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { MARKER_ROWS, useListWindow, WindowedList } from '../components/ListWindow.js';
import { footerHints, hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '@utils/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { completionEffect } from '../utils/completionUtils.js';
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
  const size = Math.max(1, Math.min(maxHeight, terminalRows - ROWS_AROUND));
  const view = useListWindow({
    count: items.length,
    room: items.length > size ? size + MARKER_ROWS : items.length,
    selected: selectedIndex,
  });
  const selected = items[selectedIndex];
  if (!selected) return null;

  const hints = footerHints('completion', {
    move: items.length > 1,
    enter: ENTER[completionEffect(selected, 'enter', chosen)],
    keys: [hint('completion', 'complete')],
  });

  // Keep the editor and selected completion together in short or narrow windows.
  if (terminalRows < 18 || width < 54) {
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Text wrap="truncate-end" {...theme.focus}>
          {GLYPHS.selected} {selectedIndex + 1}/{items.length} {selected.label ?? selected.value}
        </Text>
        {terminalRows >= 10 && (
          <KeyHints dimmed hints={hints} width={width - 1}/>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
      <Text {...theme.muted}>{plural(items.length, 'suggestion')}</Text>
      <WindowedList window={view}>
        {items.slice(view.start, view.end).map((completion, offset) => {
          const isSelected = view.start + offset === selectedIndex;
          const detail = [completion.description, completion.currentValue && `(${completion.currentValue})`].filter(Boolean).join(' ');
          return (
            <Box key={view.start + offset} paddingLeft={1}>
              <Text {...theme.focus}>{isSelected ? GLYPHS.selected : ' '} </Text>
              <Box width="30%">
                <Text {...(isSelected ? theme.focus : undefined)} bold={isSelected} wrap="truncate">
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
      </WindowedList>
      <KeyHints hints={hints} width={width - 1}/>
    </Box>
  );
}
