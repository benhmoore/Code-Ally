/** Compact, event-driven activity line for the live UI region. */
import React, { useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { TodoItem } from '@services/TodoManager.js';
import { ActivityEventType, ToolCallState } from '@shared/index.js';
import { ProgressIndicator } from './ProgressIndicator.js';
import { FreshnessLabel } from './FreshnessLabel.js';
import { formatElapsed } from '@utils/time.js';
import { useSecondsLeft } from '../hooks/useSecondsLeft.js';
import { setTerminalProgress, clearTerminalProgress } from '@utils/terminal.js';
import { UI_DELAYS } from '@config/constants.js';
import { fitHints, hint, hintText, KeyHints } from '../keys/KeyHints.js';
import { useTheme } from '../theme/ThemeProvider.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import { usePermissionSnapshot } from '../hooks/usePermissionPolicy.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useKeyOwner, useLiveHints } from '../keys/KeyRouter.js';
import { padAnsiToWidth, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { joined, SEPARATOR } from '@utils/format.js';
import { AWAITING_USER } from '@utils/toolStatus.js';
import { GLYPHS } from '../theme/glyphs.js';

interface StatusIndicatorProps {
  isProcessing: boolean;
  /** When the turn began, which may be long before it is looked at. */
  workingSince?: number;
  /** A request is out, or about to be, and nothing has come back. */
  isUnanswered?: boolean;
  /** Since when the model has sent nothing, while it owes something. */
  getQuietSince?: () => number | undefined;
  activity?: string;
  /** The request failed as `activity` says, and is sent again then. */
  retryAt?: number;
  isCompacting?: boolean;
  isCancelling?: boolean;
  /** A command the user started with `!` is running, with or without a turn. */
  isRunningCommand?: boolean;
  activeToolCalls?: ToolCallState[];
  /** Draw nothing but keep the timing. A request in front already says what the agent waits for. */
  hidden?: boolean;
  /** A request is in front, which itself says that the user is waited for. */
  asked?: boolean;
  activityStream?: ActivityStream;
  /** The conversation is one of an agent, which Escape leaves and Ctrl+C stops. */
  child?: boolean;
  /** Something is written, which Ctrl+C clears first. */
  hasDraft?: boolean;
}

const INTERRUPT = hint('composer', 'interrupt');
const STOP_AGENT = hint('app', 'interrupt', 'stop');
/** On the way out of the conversation of an agent. */
export const LEAVE_AGENT = hint('composer', 'interrupt', 'back to main');
const BACK = hint('composer', 'interrupt', 'back');
/** Columns for a hint in full beside the others. */
const ROOMY_WIDTH = 60;

/** What typing does in the meantime, at the right edge as far as it fits. */
const STEERING_HINTS = [hint('composer', 'send', 'steer'), hint('composer', 'queue')];
const WAITING_HINTS = [hint('composer', 'send', 'queue')];

/**
 * The label alternates between 'Thinking' and 'Running tools' on every tool
 * step; padding it to the widest keeps elapsed time and 'esc interrupt' still.
 */
const LABEL_WIDTH = 'Running tools'.length;
/** Shortened further, a label says nothing. */
const SHORT_LABEL = 'Thinking'.length;
/** Less of the reason for a retry says nothing. */
const REASON_WIDTH = 16;
/** One cell of right padding keeps the steering hint off the last column. */
const RIGHT_GUTTER = 1;
const HINT_GAP = 2;

/** Only the selected conversation's own executing tools describe its work.
 * Nested child calls and background fleet activity never imply foreground waiting. */
const isInView = (call: ToolCallState, parentId?: string) => !call.parentId || call.parentId === parentId;
/** What the user runs themselves says nothing about the agent. */
const isOwnCall = (call: ToolCallState, parentId?: string) => !call.userCommand && isInView(call, parentId);

const secondsSince = (time: number): number => Math.max(0, Math.floor((Date.now() - time) / 1000));

function foregroundWorkLabel(toolCalls: ToolCallState[], parentId?: string): string | undefined {
  if (toolCalls.some(call => isOwnCall(call, parentId) && call.status === 'awaiting_user')) return AWAITING_USER;
  const executing = toolCalls.filter(call => isOwnCall(call, parentId) && call.status === 'executing');
  const wait = executing.find(call => call.toolName === 'wait');
  if (wait) {
    const ids: unknown = wait.arguments?.task_ids;
    return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && id.startsWith('agent-'))
      ? ids.length === 1
        ? 'Waiting for agent'
        : 'Waiting for agents'
      : 'Waiting';
  }
  return executing.length > 0 ? 'Running tools' : undefined;
}

/**
 * Layout invariants:
 * - idle renders nothing;
 * - active work occupies exactly one row;
 * - the full todo list is never duplicated into the shell;
 * - elapsed time updates at a calm five-second cadence.
 */
export const StatusIndicator: React.FC<StatusIndicatorProps> = ({
  isProcessing,
  workingSince,
  isUnanswered = false,
  getQuietSince,
  activity,
  retryAt,
  isCompacting = false,
  isCancelling = false,
  isRunningCommand = false,
  activeToolCalls = [],
  hidden = false,
  asked = false,
  activityStream: selectedActivityStream,
  child = false,
  hasDraft = false,
}) => {
  const theme = useTheme();
  const { reviewing } = usePermissionSnapshot('manual');
  // Hints name only what the keys would do right now.
  const enterOwner = useKeyOwner('enter');
  const ownParentId = selectedActivityStream?.getParentId();
  const active = isProcessing || isCompacting || isCancelling || isRunningCommand;
  const width = useContentWidth();
  const keys = useLiveHints([
    ...(isCancelling ? [] : child ? hasDraft ? [] : [STOP_AGENT] : [INTERRUPT]),
    ...(child ? [width >= ROOMY_WIDTH ? LEAVE_AGENT : BACK] : []),
  ]);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [phaseStartedAt, setPhaseStartedAt] = useState(Date.now());
  // Compacting and stopping are timed on their own.
  const startedAt = isCompacting || isCancelling ? phaseStartedAt : workingSince ?? phaseStartedAt;
  const [elapsedSeconds, setElapsedSeconds] = useState(() => secondsSince(startedAt));
  const toolCallsRef = useRef(activeToolCalls);

  toolCallsRef.current = activeToolCalls;

  /** Tools and the user may take minutes without a word, so then the silence says nothing. */
  const getSilenceMs = React.useCallback(() => {
    const quietSince = getQuietSince?.();
    return quietSince === undefined || foregroundWorkLabel(toolCallsRef.current, ownParentId)
      ? null : Date.now() - quietSince;
  }, [getQuietSince, ownParentId]);

  useEffect(() => {
    if (active) setPhaseStartedAt(Date.now());
  }, [active, isCompacting, isCancelling]);

  useEffect(() => {
    if (!active) return undefined;
    const update = () => setElapsedSeconds(secondsSince(startedAt));
    update();
    const interval = setInterval(update, 5000);
    return () => clearInterval(interval);
  }, [active, startedAt]);

  useEffect(() => {
    try {
      const registry = ServiceRegistry.getInstance();
      const todoManager = registry.get('todo_manager');
      const activityStream = selectedActivityStream ?? registry.get('activity_stream');
      if (child) {
        setTodos([]);
        return undefined;
      }
      const refresh = () => setTodos(todoManager?.getTodos() ?? []);
      refresh();
      return activityStream?.subscribe(ActivityEventType.TODO_UPDATE, refresh);
    } catch {
      return undefined;
    }
  }, [child, selectedActivityStream]);

  // Terminal-tab progress is external to the Ink frame. Polling here does not
  // cause React renders and only emits when the long-running state changes.
  useEffect(() => {
    if (!active) {
      clearTerminalProgress();
      return undefined;
    }
    const update = () => {
      const now = Date.now();
      const longRunning = toolCallsRef.current.some(call => {
        if (!isInView(call, ownParentId) || call.status !== 'executing' || call.executionStartTime === undefined)
          return false;
        return now - call.executionStartTime >= UI_DELAYS.TOOL_DURATION_DISPLAY_THRESHOLD;
      });
      if (longRunning) setTerminalProgress(0, 'indeterminate');
      else clearTerminalProgress();
    };
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [active, ownParentId]);

  useEffect(() => () => clearTerminalProgress(), []);

  const completedCount = todos.filter(todo => todo.status === 'completed').length;
  const todoProgress = todos.length > 0 ? `todo ${completedCount}/${todos.length}` : null;
  const secondsLeft = useSecondsLeft(retryAt);
  const retrying = secondsLeft === undefined ? undefined : secondsLeft > 0 ? `Retrying in ${secondsLeft}s` : 'Retrying';
  const workLabel = foregroundWorkLabel(activeToolCalls, ownParentId);
  const state = isCancelling
    ? 'Canceling'
    : isCompacting
      ? 'Compacting conversation'
      : (reviewing ? 'Reviewing operation' : retrying ?? activity ?? workLabel ?? (isProcessing ? 'Thinking' : 'Running command'));

  // A hollow circle flashing on and off while the request is out with nothing
  // back; the arc means output is actually arriving.
  const showBlink = isUnanswered && !activity && !reviewing && !workLabel && !isCancelling && !isCompacting;
  const time = formatElapsed(elapsedSeconds);
  // One padding cell, one indicator and FreshnessLabel's leading space form
  // the same label gutter as the idle shell row. Metadata never pushes it out.
  const besideSuffix = (text: string) => width - 3 - RIGHT_GUTTER - visibleLength(text);
  const suffixWith = (...times: string[]) => [todoProgress, ...times, ...(width >= 32 ? keys.map(hintText) : [])]
    .filter(Boolean).map(value => SEPARATOR + value).join('');
  const timed = suffixWith(time);
  // What it is doing says more than for how long.
  const suffix = besideSuffix(timed) < Math.min(SHORT_LABEL, visibleLength(state)) ? suffixWith() : timed;
  const labelWidth = Math.max(1, besideSuffix(suffix));
  // Why it failed is worth a place only where enough of it can be read.
  const label = state === retrying && labelWidth >= visibleLength(state) + SEPARATOR.length + REASON_WIDTH ? joined(state, activity) : state;
  const truncatedLabel = truncateAnsiToWidth(label.replace(/\s+/g, ' '), labelWidth);
  const visibleLabel = suffix
    ? padAnsiToWidth(truncatedLabel, Math.min(LABEL_WIDTH, labelWidth))
    : truncatedLabel;

  const canWrite = !isCancelling && !isCompacting && enterOwner === 'composer';
  const hintWidth = labelWidth - visibleLength(visibleLabel) - HINT_GAP;
  const steering = canWrite ? fitHints(isProcessing ? STEERING_HINTS : WAITING_HINTS, hintWidth) : [];

  if (!active || hidden || (asked && state === AWAITING_USER)) return null;

  return (
    <Box paddingLeft={1} paddingRight={RIGHT_GUTTER} width={width} justifyContent="space-between">
      <Box>
        {state === AWAITING_USER ? <Text {...theme.warning}>{GLYPHS.needsYou}</Text> : (
          <ProgressIndicator
            type={showBlink ? 'blink' : 'arc'}
            role={isCancelling ? 'danger' : showBlink ? 'muted' : 'accent'}
          />
        )}
        <FreshnessLabel
          text={visibleLabel}
          getSilenceMs={getSilenceMs}
          tone={isCancelling ? theme.danger : undefined}
          dimmed={showBlink}
        />
        <Text {...theme.muted}>{suffix}</Text>
      </Box>
      {steering.length > 0 && <KeyHints dimmed hints={steering} width={hintWidth}/>}
    </Box>
  );
};
