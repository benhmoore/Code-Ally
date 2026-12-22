import React from 'react';
import { Box, Text } from 'ink';
import { Message } from '@shared/index.js';
import { MarkdownText } from './MarkdownText.js';
import { ImageStrip } from './ImageStrip.js';
import { TEXT_LIMITS } from '@config/constants.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { UI_COLORS } from '../constants/colors.js';
import { formatDuration } from '../utils/timeUtils.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { isActualUserMessage } from '@utils/messagePersistence.js';

interface MessageDisplayProps {
  /** Message to display */
  message: Message;
  /** Configuration (for show_thinking_in_chat) */
  config?: any;
  /** Current agent name (to prefix non-ally responses) */
  currentAgent?: string;
  /**
   * Available content width in columns, accounting for the message indent
   * applied by the parent. Falls back to the conversation content width.
   */
  width?: number;
  /** The message is still being written. */
  streaming?: boolean;
}

/**
 * MessageDisplay Component
 *
 * Renders individual messages with role-appropriate styling.
 *
 * Message Types:
 * - User: Bold text with "> " prefix on a full-width background fill
 * - Assistant: Green markdown-style content (simplified for now)
 * - System: Dim gray text
 * - Tool: Cyan text with indentation
 *
 * Performance:
 * - Memoized to prevent re-renders (messages never change)
 * - Critical for smooth performance with long conversations
 */
/**
 * Format agent name for display
 * e.g., "talk-back-agent" -> "Talk Back Agent"
 */
const formatAgentName = (agentName: string): string => {
  return agentName
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
};

const MessageDisplayComponent: React.FC<MessageDisplayProps> = ({ message, config, currentAgent, width, streaming }) => {
  const { role, content, name } = message;
  const showThinking = config?.show_thinking_in_chat ?? false;
  const fallbackWidth = useContentWidth();
  const contentWidth = width ?? fallbackWidth;
  const marks = useCopyMarks();

  // User messages - bold with prompt prefix on a filled block
  if (role === 'user') {
    if (!isActualUserMessage(message)) {
      return <Box flexDirection="column"><Text dimColor>{marks.line(`↳ ${content}`)}</Text></Box>;
    }
    return (
      <Box width={contentWidth} paddingY={1} flexDirection="column" backgroundColor={UI_COLORS.USER_PROMPT_BACKGROUND}>
        {message.images && <ImageStrip images={message.images} width={contentWidth} paddingLeft={2} marginBottom={1}/>}
        <Box>
          <Box flexShrink={0}><Text color={UI_COLORS.PRIMARY} bold>{marks.decoration('> ')}</Text></Box>
          <Box flexShrink={1}><Text color={UI_COLORS.USER_PROMPT_TEXT} bold>{marks.line(content)}</Text></Box>
        </Box>
      </Box>
    );
  }

  // Assistant messages - markdown-formatted with syntax highlighting
  if (role === 'assistant') {
    // Handle empty or undefined content
    // Trim all leading/trailing whitespace for clean display
    const safeContent = (content || '').trim();

    // Get thinking from message field (native reasoning from model)
    // Trim all leading/trailing whitespace for clean display
    const thinking = message.thinking?.trim() || null;

    // Check if this is a command response that should be styled in yellow
    const isCommandResponse = message.metadata?.isCommandResponse === true;
    // Check if this is an error message that should be styled in red
    const isError = message.metadata?.isError === true;

    // Get agent name from metadata (persisted) or fallback to current agent prop (live)
    const messageAgentName = message.metadata?.agentName || currentAgent;

    // Show agent name prefix for non-ally agents
    const showAgentPrefix = messageAgentName && messageAgentName !== 'ally';
    const agentPrefix = showAgentPrefix ? `${formatAgentName(messageAgentName)} > ` : '';

    return (
      <Box flexDirection="column">
        {thinking && (showThinking || (message.thinkingStartTime && message.thinkingEndTime)) ? (
          <Box width={contentWidth}>
            <Text dimColor italic wrap="wrap">
              {marks.line(showThinking
                ? `∴ ${thinking}`
                : `∴ Thought for ${formatDuration(message.thinkingEndTime! - message.thinkingStartTime!)}`)}
            </Text>
          </Box>
        ) : null}
        {safeContent && (
          isError ? (
            <Text color={UI_COLORS.ERROR}>
              {marks.line(agentPrefix + safeContent)}
            </Text>
          ) : isCommandResponse ? (
            <Text color={UI_COLORS.PRIMARY}>
              {marks.line(agentPrefix + safeContent)}
            </Text>
          ) : (
            <>
              {showAgentPrefix && (
                <Text dimColor italic>{agentPrefix}</Text>
              )}
              <MarkdownText content={safeContent} width={contentWidth} hyperlinks={terminalHyperlinksEnabled(config)} streaming={streaming} />
            </>
          )
        )}
        {/* Note: Tool calls are now displayed via ToolCallDisplay in ConversationView */}
      </Box>
    );
  }

  // System messages - dim gray
  if (role === 'system') {
    return (
      <Box>
        <Text dimColor color={UI_COLORS.TEXT_DIM}>
          {marks.line(content)}
        </Text>
      </Box>
    );
  }

  // Tool response messages - cyan with indentation
  if (role === 'tool') {
    // Format tool name if provided
    const toolName = name ? `[${name}]` : '[Tool]';

    // Truncate long content for display
    const displayContent = content.length > TEXT_LIMITS.CONTENT_PREVIEW_MAX
      ? `${content.slice(0, TEXT_LIMITS.CONTENT_PREVIEW_MAX - 3)}...`
      : content;

    return (
      <Box flexDirection="column" paddingLeft={2}>
        <Text color={UI_COLORS.TEXT_DIM} dimColor>
          {toolName}
        </Text>
        <Text color="white" dimColor>
          {displayContent}
        </Text>
      </Box>
    );
  }

  // Fallback for unknown message types
  return (
    <Box>
      <Text>{content}</Text>
    </Box>
  );
};

/**
 * Memoized MessageDisplay
 *
 * Messages are immutable - they never change once created.
 * This prevents ALL re-renders for completed messages (huge performance win).
 */
export const MessageDisplay = React.memo(
  MessageDisplayComponent,
  (prevProps, nextProps) => {
    // Messages are immutable - if the reference is the same, content is identical
    // Also check if currentAgent changed (affects prefix display)
    return (
      prevProps.message === nextProps.message &&
      prevProps.config === nextProps.config &&
      prevProps.currentAgent === nextProps.currentAgent &&
      prevProps.width === nextProps.width &&
      prevProps.streaming === nextProps.streaming
    );
  }
);
