import React from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import type { ConversationViewSnapshot } from '@services/ConversationViewStore.js';
import { StatusIndicator } from './StatusIndicator.js';
import { useConversationSelector, selectActivity, shallowEqual, type ConversationSnapshot, type ConversationSource } from '../hooks/useConversationSelector.js';

const selectStatus = (view: ConversationSnapshot) => {
  const { isThinking: isProcessing, ...activity } = selectActivity(view);
  return { ...activity, isProcessing, activity: view.progress?.message, activeToolCalls: view.activeToolCalls };
};
type Props = Omit<React.ComponentProps<typeof StatusIndicator>, keyof ReturnType<typeof selectStatus>> & {
  source: ConversationSource;
  /** Stable session identity; changing it resets presentation-only timing. */
  ownerId?: string;
};
export const ConversationStatus = React.memo(function ConversationStatus({ source, ownerId, ...props }: Props) {
  const status = useConversationSelector(source, selectStatus, shallowEqual);
  return <StatusIndicator key={ownerId} {...props} {...status}/>;
});

const selectFallback = (view: ConversationViewSnapshot) => view.fallback;

const IDLE_HINTS = [hint('transcript', 'pageUp', 'history'), hint('composer', 'find'), hint('app', 'details')];
/** Between the state and the hints. */
const GAP = 2;

interface IdleStatusProps {
  agentName?: string;
  completed?: boolean;
  /** Nothing can answer yet, which comes before anything else there is to say. */
  noModel?: boolean;
}

export function IdleStatus({ agentName, completed, noModel }: IdleStatusProps) {
  const theme = useTheme();
  const width = useInnerWidth() - 1;
  const state = noModel ? 'No model yet · /config setup' : `${completed ? `${GLYPHS.done} Completed` : `${GLYPHS.waiting} Ready`}${agentName ? ` · ${agentName}` : ''}`;
  return (
    <Box paddingX={1} columnGap={GAP} justifyContent="space-between">
      <Text {...(noModel ? theme.warning : theme.muted)} wrap="truncate-end">{state}</Text>
      <AmbientHints hints={IDLE_HINTS} width={width - visibleLength(state) - GAP}/>
    </Box>
  );
}

export function ActiveModel({ source, model }: { source: ConversationSource; model?: string | null }) {
  const fallback = useConversationSelector(source, selectFallback);
  return <Text>{fallback ? fallback.connection + ' · ' + fallback.model : model || 'no model'}</Text>;
}
