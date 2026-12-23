/** What happened in the conversation besides its messages: a line across it where its history changed, a quiet row otherwise. */
import React from 'react';
import { Box, Text } from 'ink';
import type { PlacedMark } from '@utils/conversationMarks.js';
import { truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { GLYPHS, RULE } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { Lines } from './Lines.js';
import { markText } from './marks.js';

const GUTTER = `${GLYPHS.child} `;

export function SessionMark({ mark, width }: { mark: PlacedMark; width: number }) {
  const theme = useTheme();
  const marks = useCopyMarks();
  const text = markText(mark);
  switch (mark.kind) {
    case 'arrival':
      return <Text {...theme.muted}>{marks.decoration(GUTTER)}{truncateAnsiToWidth(text, Math.max(1, width - GUTTER.length))}</Text>;
    case 'interrupted':
      return <Lines text={text} lead={`${mark.failed ? GLYPHS.failed : GLYPHS.canceled} `} width={width}
        style={mark.failed ? theme.danger : theme.muted}/>;
    case 'compaction':
    case 'rewind': {
      const [title = '', ...details] = text.split('\n');
      const failures = mark.kind === 'rewind' ? mark.failedRestorations?.length ?? 0 : 0;
      return (
        <Box flexDirection="column" width={width}>
          <Text wrap="truncate-end">
            <Text {...theme.muted}>{RULE.repeat(2)} </Text>{title}
            <Text {...theme.muted}> {RULE.repeat(Math.max(0, width - visibleLength(title) - 4))}</Text>
          </Text>
          {details.map((detail, index) => {
            const failed = index >= details.length - failures;
            return <Lines key={detail} text={detail} width={width} gutter={GUTTER} lead={failed ? `${GLYPHS.failed} ` : ''}
              style={failed ? theme.danger : theme.muted}/>;
          })}
        </Box>
      );
    }
  }
}
