/** The suggestions below the prompt. */
import React from 'react';
import { Box, Text } from 'ink';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useListWindow, WindowedList } from '../components/ListWindow.js';
import { footerHints, hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '@utils/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { completionEffect } from '../utils/completionUtils.js';
import type { CompletionMenu } from './useCompletions.js';

/** Suggestions shown at once in a tall window, with the lines that count the others. */
const MOST_ROWS = 12;
/** The rows for a list with a blank row and a title above it. */
const TITLE_ROWS = 10;
/** Narrower than this, a description has no room beside the name. */
const DESCRIBED_WIDTH = 54;

/** What Enter does, in a word. */
const ENTER = { send: 'send as typed', run: 'run', insert: 'accept' } as const;

export function CompletionList({ menu: { items, index: selectedIndex, chosen, source }, room }: {
  menu: CompletionMenu;
  /** Rows there are for all of it. It takes one row whatever it is given. */
  room: number;
}) {
  const theme = useTheme();
  const width = useInnerWidth() - 1;
  const titled = room >= TITLE_ROWS;
  const hinted = room > 1;
  const view = useListWindow({
    count: items.length,
    room: Math.max(1, Math.min(MOST_ROWS, room - Number(hinted) - (titled ? 2 : 0))),
    selected: selectedIndex,
  });
  const selected = items[selectedIndex];
  if (!selected) return null;

  const described = width >= DESCRIBED_WIDTH;
  return (
    <Box flexDirection="column" marginTop={titled ? 1 : 0} paddingLeft={1}>
      {titled && <Text {...theme.muted}>{plural(items.length, 'suggestion')}</Text>}
      <WindowedList window={view}>
        {items.slice(view.start, view.end).map((completion, offset) => {
          const isSelected = view.start + offset === selectedIndex;
          const detail = [completion.description, completion.currentValue && `(${completion.currentValue})`].filter(Boolean).join(' ');
          return (
            <Box key={view.start + offset}>
              <Text {...theme.focus}>{isSelected ? GLYPHS.selected : ' '} </Text>
              <Box width={described ? '30%' : undefined}>
                <Text {...(isSelected ? theme.focus : undefined)} bold={isSelected} wrap="truncate">
                  {completion.label ?? completion.value}
                </Text>
              </Box>
              {described && detail && (
                <Box marginLeft={2} flexGrow={1}>
                  <Text {...(isSelected ? undefined : theme.muted)} wrap="truncate">{detail}</Text>
                </Box>
              )}
            </Box>
          );
        })}
      </WindowedList>
      {hinted && (
        <KeyHints width={width} hints={footerHints('completion', {
          move: items.length > 1,
          enter: ENTER[completionEffect(selected, 'enter', chosen, source.text)],
          keys: [hint('completion', 'complete')],
        })}/>
      )}
    </Box>
  );
}
