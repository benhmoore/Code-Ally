/** The last line: how freely the agent may act, and beside it what just happened or what it is running on. */
import React, { useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { getActiveProfile } from '@config/paths.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { PermissionMode } from '../../security/PermissionMode.js';
import { Clickable } from '../components/Clickable.js';
import { ConversationMetrics, SessionCostMetric } from '../components/ConversationMetrics.js';
import { ActiveModel } from '../components/ConversationStatus.js';
import type { useAgentDiagnostics } from '../hooks/useAgentDiagnostics.js';
import { useBackgroundProcesses } from '../hooks/useBackgroundProcesses.js';
import type { ConversationSource } from '../hooks/useConversationSelector.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { usePermissionSnapshot } from '../hooks/usePermissionPolicy.js';
import { useScheduledTaskCount } from '../hooks/useScheduledTaskCount.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { hint, hintText, KeyHints } from '../keys/KeyHints.js';
import { useKeyGuard } from '../keys/KeyRouter.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { PERMISSION_MODE_LABELS } from '../../security/PermissionMode.js';
import { NoticeLine } from './NoticeLine.js';
import type { Notice } from './notices.js';
import { SEPARATOR } from '@utils/format.js';

const MODE_HINT = hintText(hint('composer', 'mode'));
const EXIT_HINTS = [hint('app', 'interrupt', 'again to exit')];
const noSubscribe = () => () => {};
const never = () => false;

function usePlanMode(): boolean {
  const plan = ServiceRegistry.getInstance().get('plan_mode_manager');
  return useSyncExternalStore(plan?.subscribe ?? noSubscribe, plan?.isActive ?? never, plan?.isActive ?? never);
}

export interface FooterProps {
  requestedMode: PermissionMode;
  onModeCycle: () => void;
  /** The next Ctrl+C leaves. */
  exitArmed: boolean;
  notice?: Notice;
  source: ConversationSource;
  model?: string | null;
  /** The agent whose conversation is in view, unless that is Ally. */
  agentName?: string;
  diagnostics: ReturnType<typeof useAgentDiagnostics>;
}

export function Footer({ requestedMode, onModeCycle, exitArmed, notice, ...metrics }: FooterProps) {
  const width = useInnerWidth();
  const rows = useTerminalRows();
  const theme = useTheme();
  const permission = usePermissionSnapshot(requestedMode);
  const planning = usePlanMode();
  // Ahead of the editor, which may have a use for Tab.
  useKeyGuard('composer', action => {
    if (action !== 'mode') return false;
    onModeCycle();
    return true;
  });
  const unrestricted = permission.effectiveMode === 'allow-all';
  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Box justifyContent="space-between" columnGap={2}>
        <Clickable onPress={onModeCycle} flexShrink={0} maxWidth={Math.max(1, width - 1)}>
          <Text wrap="truncate-end" {...(unrestricted && theme.danger)}>
            {planning && <Text {...theme.info} bold>Plan mode<Text {...theme.muted} bold={false}>{SEPARATOR}</Text></Text>}
            <Text bold={unrestricted}>{PERMISSION_MODE_LABELS[permission.requestedMode]}</Text>
            {permission.requestedMode !== permission.effectiveMode && ` → ${PERMISSION_MODE_LABELS[permission.effectiveMode]}`}
            {width >= (planning ? 60 : 48) && <Text {...theme.muted}>{SEPARATOR}{MODE_HINT}</Text>}
          </Text>
        </Clickable>
        {exitArmed ? <Box paddingRight={1}><KeyHints hints={EXIT_HINTS}/></Box>
          : notice ? <NoticeLine notice={notice}/>
            : rows >= 9 && <Metrics {...metrics} wide={width >= 58}/>}
      </Box>
      {permission.fallbackReason && <Text {...theme.muted} wrap="truncate-end">{permission.fallbackReason}</Text>}
    </Box>
  );
}

function Metrics({ source, model, agentName, diagnostics: { isDebugMode, debugStats, currentFocus }, wide }:
Pick<FooterProps, 'source' | 'model' | 'agentName' | 'diagnostics'> & { wide: boolean }) {
  const theme = useTheme();
  const processes = useBackgroundProcesses();
  const scheduled = useScheduledTaskCount();
  const usage = ServiceRegistry.getInstance().get('session_manager')?.usage;
  const profile = getActiveProfile();
  const { heapMB, tokensUsed, tokensTotal } = debugStats;
  return (
    <Box flexShrink={1} paddingRight={1}>
      <Text {...theme.muted} wrap="truncate-end">
        {isDebugMode && <Text {...theme.info}>debug{SEPARATOR}</Text>}
        <ActiveModel source={source} model={model}/>
        {wide && <ConversationMetrics source={source} kind="rate"/>}
        {isDebugMode && `${SEPARATOR}${heapMB} MB${SEPARATOR}${tokensUsed.toLocaleString()}${tokensTotal ? `/${tokensTotal.toLocaleString()}` : ''} tokens`}
        {currentFocus && `${SEPARATOR}focus ${currentFocus}`}
        <ConversationMetrics source={source} kind="context"/>
        {wide && usage && <SessionCostMetric usage={usage}/>}
        {profile !== 'default' && <>{SEPARATOR}<Text {...theme.accent}>{profile}</Text></>}
        {processes > 0 && <>{SEPARATOR}<Text {...theme.accent}>{processes} running</Text></>}
        {scheduled > 0 && `${SEPARATOR}${scheduled} scheduled`}
        {agentName && <>{SEPARATOR}<Text {...theme.accent}>{agentName}</Text></>}
      </Text>
    </Box>
  );
}
