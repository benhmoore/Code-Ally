/**
 * CompletionDropdown - Displays completion suggestions
 *
 * Features:
 * - Keyboard navigation (up/down arrows)
 * - Visual selection indicator
 * - Descriptions for each completion
 */

import React from 'react';
import { Box, Text } from 'ink';
import { Completion } from '@services/CompletionProvider.js';
import { hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { centeredWindow, visibleItemBudget } from '../utils/layout.js';
import { getCompletionAcceptDecision } from '../utils/inputInteraction.js';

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

  const visibleCount = Math.min(
    maxHeight,
    visibleItemBudget(terminalRows, { chromeRows: 10, maximum: maxHeight })
  );
  const window = centeredWindow(completions, selectedIndex, visibleCount);

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={1} width="100%">
        {/* Header */}
        <Box marginBottom={0}>
          <Text dimColor>
            {plural(completions.length, 'suggestion')}
          </Text>
        </Box>

        {/* Scroll indicator */}
        {window.above > 0 && (
          <Box justifyContent="center">
            <Text dimColor>↑ {window.above} more</Text>
          </Box>
        )}

        {/* Completion items */}
        {window.items.map((completion, idx) => {
          const actualIndex = window.start + idx;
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
        {window.below > 0 && (
          <Box justifyContent="center">
            <Text dimColor>↓ {window.below} more</Text>
          </Box>
        )}

        {/* Footer hint */}
        <KeyHints hints={hints} width={width - 1}/>
    </Box>
  );
};
