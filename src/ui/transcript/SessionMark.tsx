/** A line across the conversation where its history changed, and what came of it. */
import React from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import type { RewindNotice } from '../contexts/AppContext.js';
import { GLYPHS, RULE } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { undoneSummary } from '../utils/formatters.js';
import { Lines } from './Lines.js';

const GUTTER = `${GLYPHS.child} `;

function Mark({ title, width, children }: { title: string; width: number; children?: React.ReactNode }) {
  const theme = useTheme();
  return (
    <Box flexDirection="column" width={width}>
      <Text wrap="truncate-end">
        <Text {...theme.muted}>{RULE.repeat(2)} </Text>{title}
        <Text {...theme.muted}> {RULE.repeat(Math.max(0, width - visibleLength(title) - 4))}</Text>
      </Text>
      {children}
    </Box>
  );
}

export const CompactionMark = ({ width }: { width: number }) => <Mark title="Conversation compacted" width={width}/>;

export function RewindMark({ notice: { undoneFiles, failedRestorations }, width }: { notice: RewindNotice; width: number }) {
  const theme = useTheme();
  return (
    <Mark title="Conversation rewound" width={width}>
      {undoneSummary(undoneFiles).map(line => <Lines key={line} width={width} gutter={GUTTER} style={theme.muted} text={line}/>)}
      {failedRestorations.map(failure => <Lines key={failure} width={width} gutter={GUTTER} lead={`${GLYPHS.failed} `} style={theme.danger} text={`Could not restore ${failure}`}/>)}
    </Mark>
  );
}
