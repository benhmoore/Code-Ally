/** The last line: how freely the agent may act, and beside it what just happened or what it is running on. */
import React, { useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { getActiveProfile } from '@config/paths.js';
import { runningWork } from '@services/runningWork.js';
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
import { hint, hintText, KeyHints, type Hint } from '../keys/KeyHints.js';
import { useKeyGuard } from '../keys/KeyRouter.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { PERMISSION_MODE_LABELS } from '../../security/PermissionMode.js';
import { NoticeLine } from './NoticeLine.js';
import type { Notice } from './notices.js';
import { plural, SEPARATOR } from '@utils/format.js';
import { visibleLength } from '@utils/terminalText.js';

const MODE_HINT = hintText(hint('composer', 'mode'));
/** The longest mode with its shortcut, and the space behind it. */
const MODE_COLUMNS = 32;
const REWIND_HINT = hint('composer', 'interrupt', 'again to rewind');
const noSubscribe = () => () => {};
const never = () => false;

function usePlanMode(): boolean {
  const plan = ServiceRegistry.getInstance().get('plan_mode_manager');
  return useSyncExternalStore(plan?.subscribe ?? noSubscribe, plan?.isActive ?? never, plan?.isActive ?? never);
}

export interface FooterProps {
  requestedMode: PermissionMode;
  onModeCycle: () => void;
  /** What the key that was just pressed does when it is pressed again. */
  armed?: 'exit' | 'rewind';
  notice?: Notice;
  source: ConversationSource;
  model?: string | null;
  /** The conversation in view is one of an agent. */
  child: boolean;
  diagnostics: ReturnType<typeof useAgentDiagnostics>;
}

export function Footer({ requestedMode, onModeCycle, armed, notice, ...metrics }: FooterProps) {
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
  const again = armed && (armed === 'rewind' ? REWIND_HINT : exitHint());
  // It is shown for a moment only, and says what a key is about to do.
  if (again && visibleLength(hintText(again)) + MODE_COLUMNS > width) {
    return <Box paddingLeft={1}><KeyHints hints={[again]} width={width - 1}/></Box>;
  }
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
        {again ? <Box paddingRight={1}><KeyHints hints={[again]} width={width - MODE_COLUMNS}/></Box> : notice ? <NoticeLine notice={notice}/>
          : rows >= 9 && <Metrics {...metrics} wide={width >= 58}/>}
      </Box>
      {permission.fallbackReason && <Text {...theme.muted} wrap="truncate-end">{permission.fallbackReason}</Text>}
    </Box>
  );
}

/** Leaving stops what still runs in the background. */
function exitHint(): Hint {
  const work = runningWork(ServiceRegistry.getInstance());
  return hint('app', 'interrupt', work ? `again to exit and stop ${work.summary}` : 'again to exit');
}

function Metrics({ source, model, child, diagnostics: { isDebugMode, debugStats, currentFocus }, wide }:
Pick<FooterProps, 'source' | 'model' | 'child' | 'diagnostics'> & { wide: boolean }) {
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
        {child && <><Text {...theme.accent}>Agent</Text>{SEPARATOR}</>}
        {processes > 0 && <><Text {...theme.accent}>{plural(processes, 'command')} running</Text>{SEPARATOR}</>}
        <ActiveModel source={source} model={model}/>
        {wide && <ConversationMetrics source={source} kind="rate"/>}
        {isDebugMode && `${SEPARATOR}${heapMB} MB${SEPARATOR}${tokensUsed.toLocaleString()}${tokensTotal ? `/${tokensTotal.toLocaleString()}` : ''} tokens`}
        {currentFocus && `${SEPARATOR}focus ${currentFocus}`}
        <ConversationMetrics source={source} kind="context"/>
        {wide && usage && <SessionCostMetric usage={usage}/>}
        {profile !== 'default' && <>{SEPARATOR}<Text {...theme.accent}>{profile}</Text></>}
        {scheduled > 0 && `${SEPARATOR}${plural(scheduled, 'task')} scheduled`}
      </Text>
    </Box>
  );
}
