import React from 'react';
import { Box, Text } from 'ink';
import type { Config, Message } from '@shared/index.js';
import { isActualUserMessage } from '@utils/messagePersistence.js';
import { ImageStrip } from './ImageStrip.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { formatDisplayName } from '@utils/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { Lines } from '../transcript/Lines.js';
import { MarkdownText } from '../transcript/markdown/blocks.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { formatDuration } from '@utils/time.js';

interface MessageDisplayProps {
  message: Message;
  config?: Partial<Config>;
  /** The agent whose conversation this is, for messages that do not say who wrote them. */
  currentAgent?: string;
  /** Columns to draw in, without the indentation of the parent. The conversation's width unless given. */
  width?: number;
  /** The message is still being written. */
  streaming?: boolean;
}

/** One message as its reader sees it. Messages do not change once made, so memoizing spares long conversations. */
export const MessageDisplay = React.memo(function MessageDisplay({ message, config, currentAgent, width, streaming }: MessageDisplayProps) {
  const { role, content } = message;
  const contentWidth = useContentWidth();
  const columns = width ?? contentWidth;
  const marks = useCopyMarks();
  const theme = useTheme();

  if (role === 'user') {
    if (!isActualUserMessage(message)) return <Lines text={content} lead={`${GLYPHS.child} `} width={columns} style={theme.muted}/>;
    return (
      // The rows above and below the text belong to the fill.
      <Box width={columns} paddingY={theme.userFill.backgroundColor ? 1 : 0} flexDirection="column" {...theme.userFill}>
        {message.images && <ImageStrip images={message.images} width={columns} paddingLeft={2} marginBottom={1}/>}
        <Box>
          <Box flexShrink={0}><Text {...theme.accent} bold>{marks.decoration(`${GLYPHS.selected} `)}</Text></Box>
          <Lines text={content} width={columns - 2} style={{ bold: true }}/>
        </Box>
      </Box>
    );
  }

  if (role !== 'assistant') return <Lines text={content} width={columns} style={theme.muted}/>;

  const text = content.trim();
  const { thinkingStartTime: start, thinkingEndTime: end } = message;
  const thought = config?.show_thinking_in_chat && message.thinking?.trim()
    || (start && end && `Thought for ${formatDuration(end - start)}`);
  const agent = message.metadata?.agentName || currentAgent;
  const author = agent && agent !== 'ally' ? `${formatDisplayName(agent)}: ` : '';
  return (
    <Box flexDirection="column">
      {thought && <Lines text={thought} lead={`${GLYPHS.thought} `} width={columns} style={{ ...theme.muted, italic: true }}/>}
      {text && (message.metadata?.isError
        ? <Lines text={author + text} lead={`${GLYPHS.failed} `} width={columns} style={theme.danger}/>
        : <>
          {author && <Text {...theme.muted} italic>{author}</Text>}
          <MarkdownText content={text} width={columns} hyperlinks={terminalHyperlinksEnabled(config)} streaming={streaming}/>
        </>)}
    </Box>
  );
});
