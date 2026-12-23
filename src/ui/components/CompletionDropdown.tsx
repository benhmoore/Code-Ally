/**
 * CompletionDropdown - Displays completion suggestions
 *
 * Features:
 * - Keyboard navigation (up/down arrows)
 * - Visual selection indicator
 * - Descriptions for each completion
 */

import React, { useRef } from 'react';
import { Box, Text } from 'ink';
import { Completion } from '@services/CompletionProvider.js';
import { hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { slideWindow } from '../utils/layout.js';
import { getCompletionAcceptDecision } from '../utils/inputInteraction.js';

/** The prompt, the footer and the end of the conversation stay in view. */
const ROWS_AROUND = 10;

export interface CompletionDropdownProps {
  /** Available completions */
  completions: Completion[];
  /** Currently selected index */
  selectedIndex: number;
  /** Maximum height (number of items to show) */
  maxHeight?: number;
  /** Whether dropdown is visible */
  visible?: boolean;
}

/**
 * CompletionDropdown Component
 */
export const CompletionDropdown: React.FC<CompletionDropdownProps> = ({
  completions,
  selectedIndex,
  maxHeight = 8,
  visible = true,
}) => {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const width = useInnerWidth();
  const start = useRef(0);

  if (!visible || completions.length === 0) {
    return null;
  }

  const selectedCompletion = completions[selectedIndex];
  const enterDecision = selectedCompletion
    ? getCompletionAcceptDecision(selectedCompletion, 'enter')
    : null;

  const hints = [
    hint('completion', 'accept', enterDecision?.submit ? 'run' : 'accept'),
    hint('completion', 'complete'),
    hint('completion', ['up', 'down']),
    hint('completion', 'dismiss'),
  ];

  // Keep the editor and selected completion together in short or narrow windows.
  if (selectedCompletion && (terminalRows < 18 || width < 54)) {
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Text wrap="truncate-end" {...theme.focus}>
          {GLYPHS.selected} {selectedIndex + 1}/{completions.length} {selectedCompletion.value}
        </Text>
        {terminalRows >= 10 && (
          <KeyHints inline dimmed hints={hints} width={width - 1}/>
        )}
      </Box>
    );
  }

  const size = Math.max(1, Math.min(maxHeight, terminalRows - ROWS_AROUND));
  start.current = slideWindow({ start: start.current, size, count: completions.length, selected: selectedIndex });
  const above = start.current;
  const below = completions.length - above - size;

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
        {/* Header */}
        <Box marginBottom={0}>
          <Text dimColor>
            {plural(completions.length, 'suggestion')}
          </Text>
        </Box>

        {/* Scroll indicator */}
        {above > 0 && (
          <Box justifyContent="center">
            <Text dimColor>↑ {above} more</Text>
          </Box>
        )}

        {/* Completion items */}
        {completions.slice(above, above + size).map((completion, idx) => {
          const actualIndex = above + idx;
          const isSelected = actualIndex === selectedIndex;

          return (
            <Box key={actualIndex} paddingLeft={1}>
              {/* Selection indicator */}
              <Text {...theme.focus}>{isSelected ? GLYPHS.selected : ' '} </Text>

              {/* Value */}
              <Box width="30%">
                <Text
                  {...(completion.destructive ? theme.danger : isSelected ? theme.focus : undefined)}
                  bold={isSelected}
                  wrap="truncate"
                >
                  {completion.insertText?.startsWith('/') ? completion.insertText : completion.value}
                </Text>
              </Box>

              {/* Description */}
              {completion.description && (
                <Box marginLeft={2} flexGrow={1}>
                  <Text dimColor={!isSelected} wrap="truncate">
                    {completion.description}
                  </Text>
                  {completion.currentValue && (
                    <Text dimColor wrap="truncate">
                      {' '}({completion.currentValue})
                    </Text>
                  )}
                </Box>
              )}
            </Box>
          );
        })}

        {/* Scroll indicator */}
        {below > 0 && (
          <Box justifyContent="center">
            <Text dimColor>↓ {below} more</Text>
          </Box>
        )}

        {/* Footer hint */}
        <KeyHints hints={hints} width={width - 1}/>
    </Box>
  );
};
