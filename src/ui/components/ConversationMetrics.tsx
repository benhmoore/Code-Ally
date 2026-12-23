import React, { useSyncExternalStore } from 'react';
import { Text } from 'ink';
import type { ConversationViewSnapshot } from '@services/ConversationViewStore.js';
import { CONTEXT_THRESHOLDS } from '@config/toolDefaults.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { formatSessionCost, type SessionUsageTotals } from '@services/SessionUsage.js';
import { useConversationSelector, type ConversationSource } from '../hooks/useConversationSelector.js';
import { SEPARATOR } from '@utils/format.js';

const rate = (view: ConversationViewSnapshot) => view.generationRate;
const context = (view: ConversationViewSnapshot) => view.contextUsage;

/** Metrics update independently of the input controller and transcript. */
export const ConversationMetrics = React.memo(function ConversationMetrics({ source, kind }: {
  source: ConversationSource; kind: 'rate' | 'context';
}) {
  const theme = useTheme();
  const value = useConversationSelector(source, kind === 'rate' ? rate : context);
  if (kind === 'rate') return value !== undefined && value > 0
    ? <Text>{SEPARATOR}~{value < 10 ? value.toFixed(1) : Math.round(value)} tok/s</Text> : null;
  if (value === undefined || value <= CONTEXT_THRESHOLDS.VISIBILITY) return null;
  return <Text>{SEPARATOR}<Text {...(value >= CONTEXT_THRESHOLDS.WARNING ? theme.danger
    : value >= CONTEXT_THRESHOLDS.NORMAL ? theme.warning : undefined)}>
    {CONTEXT_THRESHOLDS.MAX_PERCENT - value}% context left
  </Text></Text>;
});

/** Read-only view of session totals (SessionManager.usage). */
export interface SessionUsageSource {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => SessionUsageTotals;
}

/** Session cost and cache savings; renders nothing until a cost has been recorded. */
export const SessionCostMetric = React.memo(function SessionCostMetric({ usage }: { usage: SessionUsageSource }) {
  const text = formatSessionCost(useSyncExternalStore(usage.subscribe, usage.getSnapshot, usage.getSnapshot));
  return text ? <Text>{SEPARATOR}{text}</Text> : null;
});
