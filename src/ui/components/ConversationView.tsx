import React, { useState, useLayoutEffect, useRef } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import type { Config, Message, ToolCallState, ToolCallTreeNode } from '@shared/index.js';
import { LAYOUT } from '@config/constants.js';
import { isActualUserMessage } from '@utils/messagePersistence.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTerminalDimensions } from '../contexts/TerminalContext.js';
import { isModelOnlyMessage } from '@services/conversationBounds.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';
import type { PlacedMark } from '@utils/conversationMarks.js';
import type { StatusMessage } from '../contexts/AppContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import type { ConnectionState } from '../hooks/useProviderDiagnostics.js';
import { plural } from '@utils/format.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { AgentHeader, type AgentRun } from '../transcript/AgentHeader.js';
import { BatchProgress } from '../transcript/BatchProgress.js';
import { CallView } from '../transcript/Details.js';
import { GroupView } from '../transcript/GroupView.js';
import { findActiveBatch, type CallBatch, type CallGroup } from '../transcript/groups.js';
import { Lines } from '../transcript/Lines.js';
import { noticeRole } from '../transcript/outcome.js';
import { SessionMark } from '../transcript/SessionMark.js';
import { StartScreen } from '../transcript/StartScreen.js';
import { buildCallTree, buildTimeline, searchText, type TimelineEntry } from '../transcript/timeline.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { liveRegionBudget } from '../utils/layout.js';
import { fitToolsToBudget } from '../utils/liveToolCalls.js';
import { presentableMarkdown } from '../utils/streamingMarkdown.js';
import { useBottomLayout } from './BottomAlignedLayout.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { ImageStrip } from './ImageStrip.js';
import { MessageDisplay } from './MessageDisplay.js';
import { TranscriptViewport } from './TranscriptViewport.js';

interface ConversationViewProps {
  messages: Message[];
  /** The agent is working on the last prompt. */
  isThinking?: boolean;
  /** The reply being streamed. */
  streamingContent?: string;
  /** Transcript key for the reply being streamed. */
  streamingKey?: string;
  /** When its text began, which is its place in the conversation. */
  streamingSince?: number;
  /** Keys that recorded messages were streamed under. */
  streamedKeys?: ReadonlyMap<string, string>;
  activeToolCalls?: ToolCallState[];
  marks?: readonly PlacedMark[];
  /** Durable notices, such as a connection that could not be reached. */
  statusMessages?: StatusMessage[];
  /** A new key resets transcript navigation, as after compaction or rewind. */
  transcriptViewKey: number;
  config?: Partial<Config>;
  connectionState?: ConnectionState;
  activeMcpCount?: number;
  totalMcpCount?: number;
  /** One-off notices from session startup, shown on the start screen. */
  startupNotices?: string[];
  /** The agent whose conversation this is, unless that is Ally. */
  run?: AgentRun;
  /** Show the details of every call without changing individual rows. */
  expandTools?: boolean;
  onToggleToolCall?: (id: string) => void;
}

const INDENT = LAYOUT.MESSAGE_INDENT;

// Bound measurement work while several tools run at once.
const MAX_VISIBLE_RUNNING_TOOLS = 8;

/** A one-line call and the blank line above it. */
const TOOL_SLOT_ROWS = 2;
/** Shorter terminals need every row for content. */
const TOOL_SLOT_MIN_TERMINAL_ROWS = 16;

/** Whether tools have run since the last message with text, so another call is likely to follow. */
function isBetweenToolCalls(messages: readonly Message[], calls: readonly ToolCallState[]): boolean {
  const lastText = messages.findLast(message => !isModelOnlyMessage(message) && message.content.trim());
  return calls.some(call => call.startTime >= (lastText?.timestamp ?? 0));
}

type LiveRow = ToolCallTreeNode | CallBatch;

export const ActiveContent = React.memo<{
  runningToolCalls: readonly LiveRow[];
  spacingBefore?: boolean;
  /** Keep room for the next call, so calls starting and ending do not move the transcript. */
  holdSlot?: boolean;
  config?: Partial<Config>;
  width: number;
  onToggleToolCall?: (id: string) => void;
}>(({ runningToolCalls, spacingBefore, holdSlot, config, width, onToggleToolCall }) => {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const layout = useBottomLayout();
  const maxActiveHeight = Math.min(liveRegionBudget(terminalRows), layout?.liveRows ?? Infinity);
  const slotRows = holdSlot && terminalRows >= TOOL_SLOT_MIN_TERMINAL_ROWS ? TOOL_SLOT_ROWS - Number(!spacingBefore) : 0;

  // Measure the actual renderer, rather than keeping a second approximation of
  // every row it can produce. This subtree
  // is absolutely positioned and clipped to zero height before it can paint.
  const visibleRunning = React.useMemo(() => runningToolCalls.slice(-MAX_VISIBLE_RUNNING_TOOLS), [runningToolCalls]);
  const measuredNodes = useRef(new Map<string, DOMElement>());
  const [measuredRows, setMeasuredRows] = useState(new Map<string, number>());
  useLayoutEffect(() => {
    const next = new Map(visibleRunning.map(call => [call.id,
      measuredNodes.current.has(call.id) ? measureElement(measuredNodes.current.get(call.id)!).height : 0]));
    setMeasuredRows(previous => previous.size === next.size && [...next].every(([id, rows]) => previous.get(id) === rows)
      ? previous : next);
  }, [visibleRunning, width, config]);
  const toolView = (call: LiveRow, measuring = false) => (
    <Box key={call.id} paddingLeft={INDENT} width={width} flexShrink={0}
      ref={measuring ? node => { if (node) measuredNodes.current.set(call.id, node); else measuredNodes.current.delete(call.id); } : undefined}>
      <ErrorBoundary label={`live-tool-${call.id}`}>
        {'calls' in call
          ? <BatchProgress batch={call} width={Math.max(1, width - INDENT)} animated={!measuring}/>
          : <CallView call={call} width={Math.max(1, width - INDENT)} config={config}
              onToggle={measuring ? undefined : onToggleToolCall}/>}
      </ErrorBoundary>
    </Box>
  );
  const measurement = (
    <Box position="absolute" width={width} height={0} overflow="hidden">
      <Box position="absolute" width={width} flexDirection="column">{visibleRunning.map(call => toolView(call, true))}</Box>
    </Box>
  );
  if (maxActiveHeight === 0 || (visibleRunning.length === 0 && slotRows === 0)) return measurement;

  const hiddenToolCount = runningToolCalls.length - visibleRunning.length;
  const showHidden = hiddenToolCount > 0 && maxActiveHeight > 1;
  const noticeRows = Number(showHidden);

  // Ink can paint before a new call is measured. Nearly every call is one row.
  const rowsFor = (toolCall: LiveRow) => measuredRows.get(toolCall.id) ?? 1;
  const toolBudget = maxActiveHeight - noticeRows;
  const visibleTools = fitToolsToBudget(visibleRunning, toolBudget, rowsFor);

  // Match completed transcript spacing while keeping actual tool rows
  // ahead of whitespace when the live viewport is tight.
  const toolRows = visibleTools.reduce((sum, toolCall) => sum + rowsFor(toolCall), 0);
  const leadingGap = spacingBefore && !showHidden && toolRows > 0 && toolRows < toolBudget ? 1 : 0;
  const innerGaps = Math.max(0, visibleTools.length - 1);
  const gap = toolRows + leadingGap + innerGaps <= toolBudget ? 1 : 0;
  const toolHeight = Math.min(toolBudget, toolRows + leadingGap + innerGaps * gap);
  const constrainedHeight = Math.min(maxActiveHeight, Math.max(slotRows, noticeRows + toolHeight));

  return (
    <Box flexDirection="column" height={constrainedHeight} overflowY="hidden">
      {measurement}
      {showHidden && (
        <Box paddingLeft={INDENT} height={1} overflow="hidden">
          <Text {...theme.muted}>{plural(hiddenToolCount, 'more tool')} running</Text>
        </Box>
      )}

      <Box flexDirection="column" flexShrink={0} height={toolHeight} paddingTop={leadingGap} gap={gap} overflowY="hidden">
        {visibleTools.map(call => toolView(call))}
      </Box>
    </Box>
  );
});

type Entry = TimelineEntry & { spacingBefore: boolean };

/** The row of an entry that is still at work, if it is. */
const liveRowOf = (entry: Entry): LiveRow | undefined =>
  entry.type === 'batch' ? entry.batch : entry.type === 'call' && !isFinishedToolStatus(entry.call.status) ? entry.call : undefined;

/** When a call earns a row. Quick calls finish first and never flash one; -Infinity shows it at once. */
const revealTime = (call: ToolCallState, expandTools: boolean): number =>
  call.userCommand || call.approvedByUser || call.expanded || expandTools ||
  !['pending', 'validating', 'scheduled', 'executing'].includes(call.status)
    ? -Infinity : (call.executionStartTime ?? call.startTime) + 5000;

/**
 * The transcript, then running tools.
 * A streaming reply is a transcript entry from its first line, so finishing it
 * changes nothing on screen.
 */
export const ConversationView = React.memo(function ConversationView({
  messages,
  isThinking = false,
  expandTools = false,
  streamingContent,
  streamingKey = 'reply',
  streamingSince = Infinity,
  streamedKeys,
  activeToolCalls = [],
  marks,
  statusMessages,
  transcriptViewKey,
  config,
  connectionState,
  activeMcpCount = 0,
  totalMcpCount = 0,
  startupNotices,
  run,
  onToggleToolCall: toggleLiveCall,
}: ConversationViewProps) {
  const width = useContentWidth();
  const theme = useTheme();
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const starting = !run && messages.length === 0;

  // Finished agents have a frozen transcript. Keep their clicks in this view
  // without changing the snapshot or requiring a live conversation store.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const toggleLocalCall = React.useCallback((id: string) => {
    setToggled(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const onToggleToolCall = toggleLiveCall ?? toggleLocalCall;
  // Wake only at the next reveal deadline, even when no output is streaming.
  const [tick, refresh] = React.useReducer(n => n + 1, 0);
  const now = Date.now();
  const nextReveal = Math.min(...activeToolCalls.map(call => revealTime(call, expandTools)).filter(time => time > now));
  const visibleCalls = React.useMemo(() => activeToolCalls.filter(call => revealTime(call, expandTools) < nextReveal),
    [activeToolCalls, expandTools, nextReveal]);
  React.useEffect(() => {
    if (!Number.isFinite(nextReveal)) return;
    const timer = setTimeout(refresh, Math.max(0, nextReveal - Date.now()));
    return () => clearTimeout(timer);
  }, [nextReveal, tick]);
  const calls = React.useMemo(() => buildCallTree(visibleCalls.map(call => {
    if (expandTools) return { ...call, expanded: true };
    if (!toggleLiveCall && toggled.has(call.id)) return { ...call, expanded: !call.expanded };
    return call;
  })), [visibleCalls, expandTools, toggleLiveCall, toggled]);
  const batch = React.useMemo(() => config?.show_full_tool_output ? undefined : findActiveBatch(messages, calls),
    [messages, calls, config?.show_full_tool_output]);
  const placed = React.useMemo(() => buildTimeline({
    messages, calls, marks, statusMessages, run, turnRunning: isThinking, batch, openGroups, expanded: expandTools, config,
  }).map((entry, index): Entry => ({
    ...entry, spacingBefore: index > 0 || starting,
    key: (entry.type === 'message' && entry.message.id && streamedKeys?.get(entry.message.id)) || entry.key,
  })), [messages, calls, marks, statusMessages, run, isThinking, batch, openGroups, expandTools, config, starting, streamedKeys]);

  // Text sent alongside an approval request is discarded, so it is not shown.
  const awaitingUser = calls.some(call => call.status === 'awaiting_user');
  const streamingText = React.useMemo(() => awaitingUser || !streamingContent ? '' : presentableMarkdown(streamingContent).trim(),
    [awaitingUser, streamingContent]);
  const { entries, liveRows } = React.useMemo(() => {
    const all = [...placed];
    if (streamingText) {
      // Beside what the user started since, where its recorded message will be.
      const at = placed.findLastIndex(entry => entry.timestamp <= streamingSince) + 1;
      all.splice(at, 0, {
        type: 'message', streaming: true, key: streamingKey, spacingBefore: at > 0,
        message: { role: 'assistant', content: streamingText }, timestamp: streamingSince,
      });
    }
    // Work at the end has room kept for it. Before anything else it stays where it is.
    const end = all.findLastIndex(entry => !liveRowOf(entry)) + 1;
    return { entries: all.slice(0, end), liveRows: all.slice(end).flatMap(entry => liveRowOf(entry) ?? []) };
  }, [placed, streamingText, streamingKey, streamingSince]);
  const holdToolSlot = isThinking && !streamingText && isBetweenToolCalls(messages, calls);

  const toggleGroup = React.useCallback(({ id, calls: members }: CallGroup, open: boolean) => {
    setOpenGroups(previous => {
      const next = new Set(previous);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });
    // An open call would hold its group open.
    if (open) for (const call of members) if (call.expanded) onToggleToolCall?.(call.id);
  }, [onToggleToolCall]);

  const renderEntry = React.useCallback((entry: Entry) => {
    const indent = entry.type === 'message' && entry.message.role === 'user' ? 0 : INDENT;
    const columns = Math.max(1, width - indent);
    const view = () => {
      switch (entry.type) {
        case 'message':
        case 'thought':
          return <MessageDisplay message={entry.message} config={config} width={columns}
            streaming={entry.type === 'message' && entry.streaming}/>;
        case 'agent': return <AgentHeader run={entry.run} width={columns} hyperlinks={terminalHyperlinksEnabled(config)}/>;
        case 'call':
          return <CallView call={entry.call} width={columns} config={config} onToggle={onToggleToolCall}/>;
        case 'group':
          return <GroupView group={entry.group} open={entry.open} width={columns} config={config}
            onToggle={() => toggleGroup(entry.group, entry.open)} onToggleCall={onToggleToolCall}/>;
        case 'batch': return <BatchProgress batch={entry.batch} width={columns}/>;
        case 'mark': return <SessionMark mark={entry.mark} width={columns} expanded={expandTools}/>;
        case 'notice': return <Lines text={entry.notice.message} width={columns} style={theme[noticeRole(entry.notice.severity)]}/>;
      }
    };
    return (
      <Box flexDirection="column" marginTop={entry.spacingBefore ? 1 : 0} paddingLeft={indent} width={width}>
        <ErrorBoundary label={entry.key}>
          {view()}
          {entry.previews && <ImageStrip {...entry.previews} width={columns} marginTop={1}/>}
        </ErrorBoundary>
      </Box>
    );
  }, [width, config, onToggleToolCall, toggleGroup, theme, expandTools]);
  const searchEntry = React.useCallback((entry: Entry) => searchText(entry, config), [config]);
  const { width: terminalWidth } = useTerminalDimensions();
  const isPrompt = (entry: Entry) => entry.type === 'message' && entry.message.role === 'user' && isActualUserMessage(entry.message);

  return (
    <Box flexDirection="column">
      {starting && <StartScreen width={width} config={config} connectionState={connectionState} notices={startupNotices}
        mcpServers={{ active: activeMcpCount, total: totalMcpCount }}/>}
      <TranscriptViewport key={transcriptViewKey} entries={entries} width={width} renderItem={renderEntry} searchableText={searchEntry}
        isPrompt={isPrompt} stickyHeader={entry => entry.type === 'message' && entry.message.content.trim() ? (
          <Box width={terminalWidth} marginLeft={-LAYOUT.ROOT_PADDING_X} paddingX={LAYOUT.ROOT_PADDING_X} height={1} {...theme.userFill}>
            <Text bold wrap="truncate-end"><Text {...theme.accent}>{GLYPHS.selected} </Text>{entry.message.content.replace(/\s+/g, ' ').trim()}</Text>
          </Box>
        ) : null}>
        <ActiveContent
          runningToolCalls={liveRows}
          spacingBefore={entries.length > 0}
          holdSlot={holdToolSlot}
          config={config}
          width={width}
          onToggleToolCall={onToggleToolCall}
        />
      </TranscriptViewport>
    </Box>
  );
});
