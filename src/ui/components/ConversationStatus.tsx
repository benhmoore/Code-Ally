import React, { useCallback } from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { useKeyOwner } from '../keys/KeyRouter.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import type { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import type { ConversationViewSnapshot } from '@services/ConversationViewStore.js';
import { AgentState, agentStateWord } from './AgentState.js';
import { LEAVE_AGENT, StatusIndicator } from './StatusIndicator.js';
import { useConversationSelector, selectActivity, shallowEqual, type ConversationSnapshot, type ConversationSource } from '../hooks/useConversationSelector.js';
import { joined } from '@utils/format.js';

const selectStatus = (view: ConversationSnapshot) => {
  const { isThinking: isProcessing, ...activity } = selectActivity(view);
  return { ...activity, isProcessing, workingSince: view.workingSince, isUnanswered: view.request?.answered === false,
    streaming: view.request?.answered && view.streamingContent !== undefined,
    activity: view.progress?.message, retryAt: view.progress?.until, activeToolCalls: view.activeToolCalls };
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
/** A glyph and the space behind it. */
const GLYPH_WIDTH = 2;
/** Between the state and the hints. */
const GAP = 2;

const selectHasHistory = (view: ConversationViewSnapshot) => view.messages.length > 0 || view.activeToolCalls.length > 0;

interface IdleStatusProps {
  source: ConversationSource;
  /** How the work of an agent ended, in its own conversation. */
  outcome?: Exclude<BackgroundAgentStatus, 'running'>;
  /** The conversation is one of an agent, which Escape leaves. */
  child?: boolean;
  /** Nothing can answer yet, which comes before anything else there is to say. */
  noModel?: boolean;
}

export function IdleStatus({ source, outcome, child, noModel }: IdleStatusProps) {
  const theme = useTheme();
  const width = useInnerWidth() - 1;
  const hasHistory = useConversationSelector(source, selectHasHistory);
  // Scrolled back, the row above this one says how to scroll.
  const browsing = useKeyOwner('esc') === 'browsing';
  const hints = [...(hasHistory ? IDLE_HINTS.slice(Number(browsing)) : []), ...(child ? [LEAVE_AGENT] : [])];
  const state = noModel ? joined('No model yet', '/config setup') : outcome ? agentStateWord(outcome) : 'Ready';
  return (
    <Box paddingX={1} columnGap={GAP} justifyContent="space-between">
      <Text {...(noModel ? theme.warning : theme.muted)} wrap="truncate-end">
        {!noModel && <>{outcome ? <AgentState status={outcome}/> : GLYPHS.waiting} </>}{state}
      </Text>
      <AmbientHints hints={hints} width={width - visibleLength(state) - (noModel ? 0 : GLYPH_WIDTH) - GAP}/>
    </Box>
  );
}

export function ActiveModel({ source, model }: { source: ConversationSource; model?: string | null }) {
  const fallback = useConversationSelector(source, selectFallback);
  return <Text>{fallback ? joined(fallback.connection, fallback.model) : model || 'no model'}</Text>;
}
