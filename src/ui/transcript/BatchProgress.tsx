/** One-row progress bar for calls the agent requested together. */
import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';
import { getToolCallTiming } from '@utils/toolTiming.js';
import { useMotionEnabled } from '../components/ProgressIndicator.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { formatDuration } from '@utils/time.js';
import { callName, callTarget } from './call.js';
import { batchCells, isFailedCommand, type CallBatch } from './groups.js';
import { outcomeOf } from './outcome.js';
import { SHOW_TIME_AFTER_MS, useExecutionTime } from './Row.js';
import { SEPARATOR } from '@utils/format.js';

interface BatchProgressProps {
  batch: CallBatch;
  width: number;
  /** Off for the hidden copy used to measure height. */
  animated?: boolean;
}

function StaticTime({ call }: { call: CallBatch['calls'][number] }) {
  const theme = useTheme();
  const elapsed = useExecutionTime(call);
  return elapsed >= SHOW_TIME_AFTER_MS ? <Text {...theme.muted}>{SEPARATOR}{formatDuration(elapsed)}</Text> : null;
}

export function BatchProgress({ batch, width, animated = true }: BatchProgressProps) {
  const theme = useTheme();
  const motion = useMotionEnabled() && animated;
  const cells = batchCells(batch.calls, width);
  const filled = cells.filter(call => isFinishedToolStatus(call.status)).length;
  const executing = cells.filter(call => call.status === 'executing').length;
  const [shown, setShown] = useState(filled);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (!motion || !executing) return undefined;
    return AnimationTicker.getInstance().subscribe(() => {
      setFrame(previous => previous + 1);
      // Ease newly finished cells in instead of jumping.
      setShown(previous => previous >= filled ? filled : previous + Math.ceil((filled - previous) / 2));
    });
  }, [motion, filled, executing]);

  // A highlight travels through the executing cells, resting for one beat.
  const highlight = filled + frame % (executing + 1);
  const done = batch.calls.filter(call => isFinishedToolStatus(call.status)).length;
  const failed = batch.calls.filter(isFailedCommand).length;
  const current = batch.calls.find(call => call.status === 'executing')
    ?? batch.calls.find(call => !isFinishedToolStatus(call.status));
  const target = current && callTarget(current);
  // Placed beside the count so a long label cannot truncate it.
  const elapsed = current ? getToolCallTiming(current).executionMs : 0;

  return (
    <Box width={width} height={1} overflow="hidden">
      <Text wrap="truncate-end">
        {cells.map((call, index) => {
          if (index < (motion && executing ? Math.min(shown, filled) : filled)) {
            return <Text key={index} {...theme[outcomeOf(call).role ?? 'accent']}>━</Text>;
          }
          return (!motion || index === highlight) && index >= filled && index < filled + executing
            ? <Text key={index} {...theme.accent}>─</Text>
            : <Text key={index} {...theme.muted}>─</Text>;
        })}
        <Text {...theme.muted}> {done}/{batch.calls.length}</Text>
        {failed > 0 && <Text {...theme.danger}> ({failed} failed)</Text>}
        {animated && !motion && current ? <StaticTime key={current.id} call={current}/>
          : elapsed >= SHOW_TIME_AFTER_MS && <Text {...theme.muted}>{SEPARATOR}{formatDuration(elapsed)}</Text>}
        {current && <Text>  {callName(current)}</Text>}
        {target && <Text {...theme.muted}>{SEPARATOR}{target}</Text>}
      </Text>
    </Box>
  );
}
