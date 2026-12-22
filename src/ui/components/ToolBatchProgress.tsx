/** One-row progress bar for tool calls the agent requested together. */
import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';
import { getToolCallTiming } from '@utils/toolTiming.js';
import { UI_DELAYS } from '@config/constants.js';
import { UI_SYMBOLS } from '@config/uiSymbols.js';
import { UI_COLORS } from '../constants/colors.js';
import { getStatusColor } from '../utils/statusUtils.js';
import { formatDuration } from '../utils/timeUtils.js';
import { batchCells, type ToolBatch } from '../utils/toolBatch.js';
import { toolCallLabel } from './ToolCallDisplay.js';

interface ToolBatchProgressProps {
  batch: ToolBatch;
  width: number;
  /** Off for the hidden copy used to measure height. */
  animated?: boolean;
}

export const ToolBatchProgress: React.FC<ToolBatchProgressProps> = ({ batch, width, animated = true }) => {
  const cells = batchCells(batch.calls, width);
  const filled = cells.filter(call => isFinishedToolStatus(call.status)).length;
  const executing = cells.filter(call => call.status === 'executing').length;
  const [shown, setShown] = useState(filled);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (!animated) return undefined;
    return AnimationTicker.getInstance().subscribe(() => {
      setFrame(previous => previous + 1);
      // Ease newly finished cells in instead of jumping.
      setShown(previous => previous >= filled ? filled : previous + Math.ceil((filled - previous) / 2));
    });
  }, [animated, filled]);

  // A highlight travels through the executing cells, resting for one beat.
  const highlight = filled + frame % (executing + 1);
  const done = batch.calls.filter(call => isFinishedToolStatus(call.status)).length;
  const current = batch.calls.find(call => call.status === 'executing')
    ?? batch.calls.find(call => !isFinishedToolStatus(call.status));
  const label = current && toolCallLabel(current);
  // Placed beside the count so a long label cannot truncate it.
  const elapsed = current ? getToolCallTiming(current).executionMs : 0;

  return (
    <Box width={width} height={1} overflow="hidden">
      <Text wrap="truncate-end">
        <Text color={UI_COLORS.PRIMARY}>{UI_SYMBOLS.NAVIGATION.ARROW_RIGHT} </Text>
        {cells.map((call, index) => {
          if (index < Math.min(shown, filled)) {
            return <Text key={index} color={call.status === 'success' ? UI_COLORS.PRIMARY : getStatusColor(call.status)}>━</Text>;
          }
          return index === highlight && index < filled + executing
            ? <Text key={index} color={UI_COLORS.PRIMARY}>─</Text>
            : <Text key={index} dimColor>─</Text>;
        })}
        <Text dimColor> {done}/{batch.calls.length}</Text>
        {elapsed > UI_DELAYS.TOOL_DURATION_DISPLAY_THRESHOLD && <Text dimColor> · {formatDuration(elapsed)}</Text>}
        {label && <Text>  {label.name}</Text>}
        {label?.detail && <Text dimColor> · {label.detail}</Text>}
      </Text>
    </Box>
  );
};
