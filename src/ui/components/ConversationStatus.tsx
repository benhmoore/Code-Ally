import React, { useCallback } from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import type { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import type { ConversationViewSnapshot } from '@services/ConversationViewStore.js';
import { StatusIndicator } from './StatusIndicator.js';
import { useConversationSelector, selectActivity, shallowEqual, type ConversationSnapshot, type ConversationSource } from '../hooks/useConversationSelector.js';
import { joined } from '@utils/format.js';

const selectStatus = (view: ConversationSnapshot) => {
  const { isThinking: isProcessing, ...activity } = selectActivity(view);
  return { ...activity, isProcessing, isUnanswered: view.request?.answered === false, activity: view.progress?.message, retryAt: view.progress?.until, activeToolCalls: view.activeToolCalls };
};
type Props = Omit<React.ComponentProps<typeof StatusIndicator>, keyof ReturnType<typeof selectStatus> | 'getQuietSince'> & {
  source: ConversationSource;
  /** Stable session identity; changing it resets presentation-only timing. */
  ownerId?: string;
};
export const ConversationStatus = React.memo(function ConversationStatus({ source, ownerId, ...props }: Props) {
  const status = useConversationSelector(source, selectStatus, shallowEqual);
  // Read when it is drawn, because it changes with every piece of a reply.
  const getQuietSince = useCallback(() => source.getSnapshot().request?.quietSince, [source]);
  return <StatusIndicator key={ownerId} {...props} {...status} getQuietSince={getQuietSince}/>;
});

const selectFallback = (view: ConversationViewSnapshot) => view.fallback;

const IDLE_HINTS = [hint('transcript', 'pageUp', 'history'), hint('composer', 'find'), hint('app', 'details')];
/** Between the state and the hints. */
const GAP = 2;

/** How the run of an agent ended. */
const OUTCOMES = {
  done: `${GLYPHS.done} Completed`,
  error: `${GLYPHS.failed} Failed`,
  cancelled: `${GLYPHS.canceled} Canceled`,
} as const satisfies Record<Exclude<BackgroundAgentStatus, 'running'>, string>;

interface IdleStatusProps {
  agentName?: string;
  /** The conversation has ended, and how. */
  outcome?: keyof typeof OUTCOMES;
  /** Nothing can answer yet, which comes before anything else there is to say. */
  noModel?: boolean;
}

export function IdleStatus({ agentName, outcome, noModel }: IdleStatusProps) {
  const theme = useTheme();
  const width = useInnerWidth() - 1;
  const state = noModel ? joined('No model yet', '/config setup') : joined(outcome ? OUTCOMES[outcome] : `${GLYPHS.waiting} Ready`, agentName);
  return (
    <Box paddingX={1} columnGap={GAP} justifyContent="space-between">
      <Text {...(noModel ? theme.warning : theme.muted)} wrap="truncate-end">{state}</Text>
      <AmbientHints hints={IDLE_HINTS} width={width - visibleLength(state) - GAP}/>
    </Box>
  );
}

export function ActiveModel({ source, model }: { source: ConversationSource; model?: string | null }) {
  const fallback = useConversationSelector(source, selectFallback);
  return <Text>{fallback ? joined(fallback.connection, fallback.model) : model || 'no model'}</Text>;
}
