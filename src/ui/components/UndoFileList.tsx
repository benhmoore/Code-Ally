/**
 * UndoFileList - Interactive file list for two-stage undo flow
 *
 * Features:
 * - Shows list of recently modified files
 * - Displays diff statistics (+additions, -deletions)
 * - Keyboard navigation (up/down arrows, Enter to select)
 * - Visual selection indicator
 */

import React from 'react';
import { Box, Text } from 'ink';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { KeyHints, listHints } from '../keys/KeyHints.js';
import { displayPath } from '../theme/format.js';
import { formatDiffStats } from '../utils/formatters.js';
import { formatRelativeTime } from '../utils/timeUtils.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { centeredWindow, visibleItemBudget } from '../utils/layout.js';

import type { UndoFileListRequest } from '../hooks/useModalState.js';

export interface UndoFileListProps {
  /** File list request details */
  request: UndoFileListRequest;
  /** Whether the prompt is visible */
  visible?: boolean;
  /** Activate the option at an index, as a click on its row does. */
  onOptionPress?: (index: number) => void;
}

/**
 * UndoFileList Component
 */
export const UndoFileList: React.FC<UndoFileListProps> = ({
  request,
  visible = true,
  onOptionPress,
}) => {
  const terminalRows = useTerminalRows();

  if (!visible) {
    return null;
  }

  const { fileList, selectedIndex } = request;
  const visibleCount = visibleItemBudget(terminalRows, { chromeRows: 8, rowsPerItem: 2, maximum: 8 });
  const window = centeredWindow(fileList, selectedIndex, visibleCount);

  return (
    <InteractiveSurface scrollable title="Undo operations" meta={`${fileList.length}`} footer={<KeyHints hints={listHints('select')}/>}>
      {window.above > 0 && <Text dimColor>  ↑ {window.above} more</Text>}
      {fileList.length > 0 ? (
        <Box flexDirection="column">
          {window.items.map((fileEntry, index) => {
            const actualIndex = window.start + index;
            const isSelected = actualIndex === selectedIndex;
            const diffStats = formatDiffStats(fileEntry.stats);
            const timestamp = formatRelativeTime(fileEntry.timestamp);

            return (
              <Clickable key={fileEntry.file_path} flexDirection="column" onPress={onOptionPress && (() => onOptionPress(actualIndex))}>
                <Box>
                  {/* Selection indicator */}
                  <SelectionIndicator isSelected={isSelected}>
                    {displayPath(fileEntry.file_path)}
                  </SelectionIndicator>
                </Box>

                {/* File details: operation type, diff stats, timestamp */}
                <Box marginLeft={3}>
                  <Text dimColor>{fileEntry.operation_type} {diffStats} · {timestamp}</Text>
                </Box>
              </Clickable>
            );
          })}
        </Box>
      ) : (
        <Text dimColor>No operations to undo</Text>
      )}
      {window.below > 0 && <Text dimColor>  ↓ {window.below} more</Text>}
    </InteractiveSurface>
  );
};
