/** Undo confirmation keeps the destructive choice visible while inspecting every change. */
import React from 'react';
import { Box, Text } from 'ink';
import { createTwoFilesPatch } from 'diff';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { KeyHints, listHints } from '../keys/KeyHints.js';
import { displayPath, plural } from '../theme/format.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { stripAnsi } from '@utils/terminalText.js';
import type { UndoRequest } from '../hooks/useModalState.js';

export interface UndoPromptProps {
  request: UndoRequest;
  selectedIndex: number;
  visible?: boolean;
  onOptionPress?: (index: number) => void;
}

export const UndoPrompt: React.FC<UndoPromptProps> = ({ request, selectedIndex, visible = true, onOptionPress }) => {
  const previews = React.useMemo(() => request.previewData.map(preview => ({
    ...preview,
    diff: stripAnsi(createTwoFilesPatch(preview.file_path, preview.file_path,
      preview.current_content, preview.predicted_content)),
  })), [request.previewData]);
  const theme = useTheme();
  if (!visible) return null;
  const single = previews.length === 1 ? previews[0] : undefined;
  const effect = single?.predicted_content === '' && single.current_content !== '' ? 'File will be deleted'
    : single?.predicted_content !== '' && single?.current_content === '' ? 'File will be recreated' : undefined;
  return (
    <InteractiveSurface scrollable title="Confirm undo"
      meta={plural(request.count, 'operation')} description={effect}
      footer={<>
        {['Confirm', 'Cancel'].map((option, index) => (
          <Clickable key={option} marginLeft={2} onPress={onOptionPress && (() => onOptionPress(index))}>
            <SelectionIndicator isSelected={selectedIndex === index}>
              {option}
            </SelectionIndicator>
          </Clickable>
        ))}
        <KeyHints hints={listHints('confirm')}/>
      </>}>
      {previews.map((preview, index) => (
        <Box key={`${preview.patch_number}:${preview.file_path}`} flexDirection="column">
          <Text>{previews.length > 1 ? `${index + 1}. ` : ''}Undoing {preview.operation_type} on {displayPath(preview.file_path)}</Text>
          {preview.predicted_content === '' && preview.current_content !== '' && <Text {...theme.danger}>File will be deleted</Text>}
          {preview.predicted_content !== '' && preview.current_content === '' && <Text>File will be recreated</Text>}
          {preview.current_content !== preview.predicted_content && <Text>{preview.diff}</Text>}
        </Box>
      ))}
    </InteractiveSurface>
  );
};
