/** Where the conversation of an agent starts: which one it is, how it is doing, and what it was asked. */
import React from 'react';
import { Box, Text } from 'ink';
import type { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import { joined, SEPARATOR } from '@utils/format.js';
import { truncateAnsiToWidth } from '@utils/terminalText.js';
import { formatElapsed } from '@utils/time.js';
import { AgentState, agentStateWord } from '../components/AgentState.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { MarkdownText } from './markdown/blocks.js';

export interface AgentRun {
  id: string;
  /** In a few words. */
  subject?: string;
  instruction?: string;
  model?: string;
  status: BackgroundAgentStatus;
  stopping?: boolean;
  startTime: number;
  endTime: number | null;
}

const NAME = 'Agent';
/** The state, and the space behind it. */
const LEAD = 2;

export function AgentHeader({ run, width, hyperlinks }: { run: AgentRun; width: number; hyperlinks?: boolean }) {
  const theme = useTheme();
  const { subject, instruction, model, status, stopping, startTime, endTime } = run;
  const room = Math.max(1, width - LEAD);
  // A running one has the status row for its time, which changes every second.
  const time = endTime !== null && formatElapsed(Math.round((endTime - startTime) / 1000));
  return (
    <Box flexDirection="column" width={width}>
      <Text>
        <AgentState status={status} stopping={stopping}/> <Text bold>{NAME}</Text>
        {subject && truncateAnsiToWidth(SEPARATOR + subject, Math.max(1, room - NAME.length))}
      </Text>
      <Box paddingLeft={LEAD}>
        <Text {...theme.muted}>{truncateAnsiToWidth(joined(agentStateWord(status, stopping), time, model), room)}</Text>
      </Box>
      {instruction && <Box marginTop={1} paddingLeft={LEAD}><MarkdownText content={instruction} width={room} hyperlinks={hyperlinks}/></Box>}
    </Box>
  );
}
