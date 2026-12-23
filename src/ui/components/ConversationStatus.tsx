import React from 'react';
import { Box, Text } from 'ink';
import { useTerminalWidth } from '../hooks/useTerminalWidth.js';
import type { ConversationViewSnapshot } from '@services/ConversationViewStore.js';
import { StatusIndicator } from './StatusIndicator.js';
import { useConversationSelector, selectActivity, shallowEqual, type ConversationSnapshot, type ConversationSource } from '../hooks/useConversationSelector.js';

const selectStatus = (view: ConversationSnapshot) => {
  const { isThinking: isProcessing, ...activity } = selectActivity(view);
  return { ...activity, isProcessing, activity: view.progress?.message ?? view.confirmation, activeToolCalls: view.activeToolCalls };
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

const selectConfirmation = (view: ConversationViewSnapshot) => view.confirmation;
const selectFallback = (view: ConversationViewSnapshot) => view.fallback;

export function IdleStatus({ source, agentName, completed, compact }: {
  source: ConversationSource; agentName?: string; completed?: boolean; compact?: boolean;
}) {
  const confirmation = useConversationSelector(source, selectConfirmation);
  const width = useTerminalWidth();
  if (compact && !confirmation) return null;
  return (
    <Box paddingX={1} justifyContent="space-between">
      {confirmation ? <Text wrap="truncate-end">{confirmation}</Text> : (
        <>
          <Text dimColor wrap="truncate-end">○ {completed ? 'Completed' : 'Ready'}{agentName && ' · ' + agentName}</Text>
          {width >= 55 && <Text dimColor>PgUp history · Ctrl+F find{width >= 78 && ' · Ctrl+O details'}</Text>}
        </>
      )}
    </Box>
  );
}

export function ActiveModel({ source, model }: { source: ConversationSource; model?: string | null }) {
  const fallback = useConversationSelector(source, selectFallback);
  return <Text>{fallback ? fallback.connection + ' · ' + fallback.model : model || 'no model'}</Text>;
}
