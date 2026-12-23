/**
 * LibraryClearConfirmation - Confirmation prompt for clearing all saved prompts
 *
 * Shows a simple confirmation dialog before clearing all saved prompts.
 */

import React from 'react';
import { Box, Text } from 'ink';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { listHints, KeyHints } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { InteractiveSurface } from './InteractiveSurface.js';

export interface LibraryClearConfirmationProps {
  /** Number of prompts that will be cleared */
  promptCount: number;
  /** Currently selected option index (0=Confirm, 1=Cancel) */
  selectedIndex: number;
  /** Whether the prompt is visible */
  visible?: boolean;
  /** Activate the option at an index, as a click on its row does. */
  onOptionPress?: (index: number) => void;
}

/**
 * LibraryClearConfirmation Component
 */
export const LibraryClearConfirmation: React.FC<LibraryClearConfirmationProps> = ({
  promptCount,
  selectedIndex,
  visible = true,
  onOptionPress,
}) => {
  const theme = useTheme();
  if (!visible) return null;

  const options = ['Confirm', 'Cancel'];

  return (
    <InteractiveSurface
      title="Clear saved prompts"
      tone="danger"
      description={`Permanently delete ${plural(promptCount, 'prompt')}. This cannot be undone.`}
      footer={<KeyHints hints={listHints('select')}/>}
    >
          <Box flexDirection="column">
            {options.map((option, idx) => {
              const isSelected = idx === selectedIndex;

              return (
                <Clickable key={idx} onPress={onOptionPress && (() => onOptionPress(idx))}>
                  <SelectionIndicator isSelected={isSelected}>
                    <Text {...(option === 'Confirm' && theme.danger)}>{option}</Text>
                  </SelectionIndicator>
                </Clickable>
              );
            })}
          </Box>

    </InteractiveSurface>
  );
};
