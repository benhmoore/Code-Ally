import React, { useState, useLayoutEffect, useRef } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useBottomLayout } from './BottomAlignedLayout.js';
import { TranscriptViewport } from './TranscriptViewport.js';
import { Message, ToolCallState, ToolCallTreeNode, Config } from '@shared/index.js';
import { isModelOnlyMessage } from '@services/conversationBounds.js';
import { MessageDisplay } from './MessageDisplay.js';
import { ToolCallDisplay } from './ToolCallDisplay.js';
import { CompactionNotice, RewindNotice, StatusMessage } from '../contexts/AppContext.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { basename, dirname, join } from 'path';
import { execSync } from 'child_process';
import { isRejectedEdit, resolveToolVisibility } from '../utils/toolVisibility.js';
import { isModelOnlyToolOutput } from '@utils/toolResultContent.js';
import { LAYOUT } from '@config/constants.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { createDivider } from '../utils/uiHelpers.js';
import { displayPath, homePath, plural, truncateMiddle } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { canGroupToolCall, failedCommandsText, findRecoveredFailures, groupToolCallTimeline } from '../utils/toolCallSummaries.js';
import { isActualUserMessage } from '@utils/messagePersistence.js';
import type {
  ToolCallSummary,
  ToolCallSummaryTimelineItem,
  ToolCallTimelineItem,
} from '../utils/toolCallSummaries.js';
import { getNoticeRole, getStatusGlyph } from '../utils/statusUtils.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';
import { liveRegionBudget } from '../utils/layout.js';
import { fitToolsToBudget } from '../utils/liveToolCalls.js';
import { findActiveBatch, needsOwnRow, type ToolBatch } from '../utils/toolBatch.js';
import { ToolBatchProgress } from './ToolBatchProgress.js';
import { presentableMarkdown } from '../utils/streamingMarkdown.js';
import { ImageStrip } from './ImageStrip.js';
import { planImagePreviews, type ImagePreviews, type ImageSource } from '../utils/imagePreviews.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf-8'));

/**
 * Get the current git branch name
 */
const getGitBranch = (): string | null => {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf-8',
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'ignore']
    }).trim();
    return branch || null;
  } catch (error) {
    return null;
  }
};

interface ConversationViewProps {
  /** Array of conversation messages to display */
  messages: Message[];
  /** Whether the assistant is currently thinking/processing */
  isThinking?: boolean;
  /** Current streaming content (if any) */
  streamingContent?: string;
  /** Transcript key for the reply being streamed */
  streamingKey?: string;
  /** Keys that recorded messages were streamed under */
  streamedKeys?: ReadonlyMap<string, string>;
  /** Active tool calls to display */
  activeToolCalls?: ToolCallState[];
  /** Compaction notices to display */
  compactionNotices?: CompactionNotice[];
  /** Rewind notices to display */
  rewindNotices?: RewindNotice[];
  /** Status messages to display (connection retries, etc.) */
  statusMessages?: StatusMessage[];
  /** Key to reset transcript navigation for compaction/rewind */
  staticRemountKey: number;
  /** Config for displaying model info */
  config?: Partial<Config>;
  /** Number of active plugins */
  activePluginCount?: number;
  /** Total number of loaded plugins */
  totalPluginCount?: number;
  /** Number of connected MCP servers */
  activeMcpCount?: number;
  /** Total number of configured MCP servers */
  totalMcpCount?: number;

  /** One-off notices from session startup, shown with the header. */
  startupNotices?: string[];
  /** Current agent name (to prefix non-ally responses) */
  currentAgent?: string;
  /** Show tool details without changing individual row preferences. */
  expandTools?: boolean;
  onToggleToolCall?: (id: string) => void;
}

/**
 * Build tree structure from flat tool call list
 */
function buildToolCallTree(toolCalls: ToolCallState[]): ToolCallTreeNode[] {
  const toolCallMap = new Map<string, ToolCallTreeNode>();
  toolCalls.forEach((tc) => {
    toolCallMap.set(tc.id, { ...tc, children: [], totalChildCount: 0 });
  });

  const rootCalls: ToolCallTreeNode[] = [];
  toolCalls.forEach((tc) => {
    const toolCallWithChildren = toolCallMap.get(tc.id);
    if (!toolCallWithChildren) return;

    if (tc.parentId) {
      const parent = toolCallMap.get(tc.parentId);
      if (parent?.children) {
        parent.children.push(toolCallWithChildren);
        // Increment total count for parent
        parent.totalChildCount = (parent.totalChildCount || 0) + 1;
      } else {
        rootCalls.push(toolCallWithChildren);
      }
    } else {
      rootCalls.push(toolCallWithChildren);
    }
  });

  // Filter out invisible tools recursively
  const filterInvisibleTools = (
    calls: ToolCallTreeNode[]
  ): ToolCallTreeNode[] => {
    return calls
      .filter(call => call.visibleInChat !== false)
      .map(call => {
        if (call.children?.length) {
          call.children = filterInvisibleTools(call.children);
        }
        return call;
      });
  };

  // Process transparent wrappers: promote their children
  const processTransparentWrappers = (
    calls: ToolCallTreeNode[]
  ): ToolCallTreeNode[] => {
    const result: ToolCallTreeNode[] = [];

    for (const call of calls) {
      if (call.isTransparent && call.children?.length) {
        result.push(...processTransparentWrappers(call.children));
      } else {
        if (call.children?.length) {
          call.children = processTransparentWrappers(call.children);
        }
        result.push(call);
      }
    }

    return result;
  };

  // Filter invisible tools, then promote transparent wrappers' children.
  // (Agent delegations no longer carry ingested child tool calls — those are
  // stream-isolated to the sub-agent — so there is nothing to limit here.)
  const visibleCalls = filterInvisibleTools(rootCalls);
  return processTransparentWrappers(visibleCalls);
}

/**
 * Render tool call (children are rendered internally by ToolCallDisplay)
 */
function renderToolCallTree(
  toolCall: ToolCallTreeNode,
  level: number = 0,
  config?: any,
  compactionNotices?: CompactionNotice[],
  width?: number,
  onToggle?: (id: string) => void,
): React.ReactNode {
  return (
    <ToolCallDisplay
      key={toolCall.id}
      toolCall={toolCall}
      level={level}
      config={config}
      compactionNotices={compactionNotices}
      width={width}
      onToggle={onToggle}
    />
  );
}

/**
 * Item that can be rendered chronologically (either a message, tool call, compaction notice, rewind notice, or status message)
 */
type TimelineItem =
  | { type: 'message'; message: Message; index: number; timestamp: number; streaming?: boolean }
  | ToolCallTimelineItem
  | { type: 'compactionNotice'; notice: CompactionNotice; timestamp: number }
  | { type: 'rewindNotice'; notice: RewindNotice; timestamp: number }
  | { type: 'statusMessage'; statusMessage: StatusMessage; timestamp: number };

/**
 * Timeline items other than tool calls, which groupToolCallTimeline passes through untouched
 */
type NonToolCallTimelineItem = Exclude<TimelineItem, { type: 'toolCall' }>;
type CompletedTimelineItem = NonToolCallTimelineItem | ToolCallTimelineItem | ToolCallSummaryTimelineItem;

type TimelineEntry = {
  item: CompletedTimelineItem;
  key: string;
  spacingBefore: boolean;
  /** Images returned by the item's tool calls. */
  previews?: ImagePreviews;
};

/** A submitted prompt starts a turn; directions sent while the agent works do not. */
function startsTurn(item: NonToolCallTimelineItem): boolean {
  return item.type === 'message' && isActualUserMessage(item.message) && !item.message.metadata?.isInterjection;
}

function imageSource(item: CompletedTimelineItem): ImageSource {
  const key = timelineItemKey(item);
  switch (item.type) {
    case 'toolCall': return { key, startsTurn: false, images: item.toolCall.images ?? [] };
    case 'toolCallSummary': return { key, startsTurn: false, images: item.summary.calls.flatMap(call => call.images ?? []) };
    case 'message': return startsTurn(item)
      ? { key, startsTurn: true, images: item.message.images ?? [] } : { key, startsTurn: false, images: [] };
    default: return { key, startsTurn: false, images: [] };
  }
}

// Combine adjacent timing markers without counting idle gaps or duplicate intervals.
// Keep the original messages intact for detailed reasoning and session history.
function combineThoughts(items: TimelineItem[], recoveredFailures: ReadonlySet<string>): TimelineItem[] {
  const result: TimelineItem[] = [];
  let pending: Extract<TimelineItem, { type: 'message' }> | undefined;
  let intervals: [number, number][] = [];
  function flush() {
    if (!pending) return;
    let duration = 0;
    let previousEnd = 0;
    for (const [start, end] of intervals.sort(([a], [b]) => a - b)) {
      duration += Math.max(0, end - Math.max(start, previousEnd));
      previousEnd = Math.max(previousEnd, end);
    }
    const start = pending.message.thinkingStartTime!;
    result.push({ ...pending, message: { ...pending.message, thinkingEndTime: start + duration } });
    pending = undefined;
    intervals = [];
  }
  for (const item of items) {
    if (item.type === 'message' && item.message.role === 'assistant') {
      const { thinking, thinkingStartTime: start, thinkingEndTime: end, content } = item.message;
      if (thinking?.trim() && start && end && end >= start) {
        pending = item;
        intervals.push([start, end]);
        if (content?.trim()) flush();
        continue;
      }
      if (!content?.trim()) continue;
    }
    // Keep timing-only markers together across routine calls so hidden
    // reasoning between model requests does not split a tool run.
    if (item.type !== 'toolCall' || !canGroupToolCall(item.toolCall, recoveredFailures)) flush();
    result.push(item);
  }
  flush();
  return result;
}

function searchableText({ item }: TimelineEntry, show_full_tool_output?: boolean): string {
  switch (item.type) {
    case 'message': return item.message.content ?? '';
    case 'toolCall': return [item.toolCall.toolName, item.toolCall.error,
      item.toolCall.diffPreview?.filePath,
      item.toolCall.mcp?.label, item.toolCall.mcp?.summary, item.toolCall.mcp?.warning,
      resolveToolVisibility(item.toolCall, { show_full_tool_output }).showOutput && !isModelOnlyToolOutput(item.toolCall.toolName)
        ? item.toolCall.output : undefined].join(' ');
    case 'toolCallSummary': return item.summary.text;
    case 'statusMessage': return item.statusMessage.message;
    case 'compactionNotice': return 'Conversation compacted';
    case 'rewindNotice': return 'Conversation rewound';
  }
}

function timelineItemKey(item: CompletedTimelineItem): string {
  if (item.type === 'message') return `msg-${item.message.id || item.index}`;
  if (item.type === 'toolCall') return `tool-${item.toolCall.id}`;
  if (item.type === 'toolCallSummary') return `tool-${item.summary.calls[0]!.id}`;
  if (item.type === 'compactionNotice') return `compaction-${item.notice.id}`;
  if (item.type === 'rewindNotice') return `rewind-${item.notice.id}`;
  return `status-${item.statusMessage.id}`;
}

/**
 * Renders a collapsed group of routine tool calls as a single line,
 * styled like a completed tool call so the timeline reads consistently.
 */
const ToolCallSummaryDisplay: React.FC<{ summary: ToolCallSummary }> = ({ summary }) => {
  const theme = useTheme();
  const failed = failedCommandsText(summary.stats);
  const split = failed ? summary.text.indexOf(failed) : -1;
  return (
    <Box>
      <Text>{getStatusGlyph('success')} </Text>
      {split < 0 ? <Text dimColor wrap="truncate-end">{summary.text}</Text> : (
        <Text wrap="truncate-end">
          <Text dimColor>{summary.text.slice(0, split)}</Text>
          <Text {...theme.danger}>{failed}</Text>
          <Text dimColor>{summary.text.slice(split + failed.length)}</Text>
        </Text>
      )}
    </Box>
  );
};

// Bound measurement work while several tools run at once.
const MAX_VISIBLE_RUNNING_TOOLS = 8;

/** A one-line call and the blank line above it. */
const TOOL_SLOT_ROWS = 2;
/** Shorter terminals need every row for content. */
const TOOL_SLOT_MIN_TERMINAL_ROWS = 16;

/** Whether tools have run since the last message with text, so another call is likely to follow. */
function isBetweenToolCalls(messages: readonly Message[], calls: readonly ToolCallState[]): boolean {
  const lastText = messages.findLast(message => !isModelOnlyMessage(message) && message.content?.trim());
  return calls.some(call => call.startTime >= (lastText?.timestamp ?? 0));
}

export const ActiveContent = React.memo<{
  runningToolCalls: (ToolCallTreeNode | ToolBatch)[];
  spacingBefore?: boolean;
  /** Keep room for the next call, so calls starting and ending do not move the transcript. */
  holdSlot?: boolean;
  config?: Partial<Config>;
  compactionNotices?: CompactionNotice[];
  width: number;
  onToggleToolCall?: (id: string) => void;
}>(({ runningToolCalls, spacingBefore, holdSlot, config, compactionNotices, width, onToggleToolCall }) => {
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
  }, [visibleRunning, width, config, compactionNotices]);
  const toolView = (call: ToolCallTreeNode | ToolBatch, measuring = false) => (
    <Box key={call.id} paddingLeft={2} width={width} flexShrink={0}
      ref={measuring ? node => { if (node) measuredNodes.current.set(call.id, node); else measuredNodes.current.delete(call.id); } : undefined}>
      <ErrorBoundary label={`live-tool-${call.id}`}>
        {'calls' in call
          ? <ToolBatchProgress batch={call} width={Math.max(1, width - 2)} animated={!measuring}/>
          : renderToolCallTree(call, 0, config, compactionNotices, Math.max(1, width - 2), measuring ? undefined : onToggleToolCall)}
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
  const rowsFor = (toolCall: ToolCallTreeNode | ToolBatch) => measuredRows.get(toolCall.id) ?? 1;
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
        <Box paddingLeft={2} height={1} overflow="hidden">
          <Text dimColor>{plural(hiddenToolCount, 'more tool')} running</Text>
        </Box>
      )}

      <Box flexDirection="column" flexShrink={0} height={toolHeight} paddingTop={leadingGap} gap={gap} overflowY="hidden">
        {visibleTools.map(call => toolView(call))}
      </Box>
    </Box>
  );
});

/**
 * ConversationView - renders the transcript, then running tools.
 * A streaming reply is a transcript entry from its first line, so finishing it
 * changes nothing on screen.
 */
const ConversationViewComponent: React.FC<ConversationViewProps> = ({
  messages,
  isThinking = false,
  expandTools = false,
  streamingContent,
  streamingKey = 'reply',
  streamedKeys,
  activeToolCalls = [],
  compactionNotices = [],
  rewindNotices = [],
  statusMessages = [],
  staticRemountKey,
  config,
  activePluginCount,
  totalPluginCount,
  activeMcpCount,
  totalMcpCount,
  startupNotices = [],
  currentAgent,
  onToggleToolCall,
}) => {
  const terminalWidth = useContentWidth();
  const theme = useTheme();

  const rows = useTerminalRows();
  // Run git only for the startup header, never while switching populated conversations.
  const [gitBranch] = useState(() => messages.length ? null : getGitBranch());

  // Memoize toolCallTree with reference equality check to prevent unnecessary recalculations
  const toolCallTree = React.useMemo(() => buildToolCallTree(
    expandTools ? activeToolCalls.map(call => ({ ...call, expanded: true })) : activeToolCalls
  ), [activeToolCalls, expandTools]);
  // Calls can change state, expansion or output without changing identity.
  const { completedToolCalls, runningToolCalls } = React.useMemo(() => ({
    completedToolCalls: toolCallTree.filter(call => isFinishedToolStatus(call.status) &&
      (!isRejectedEdit(call) || call.expanded || config?.show_full_tool_output)),
    runningToolCalls: toolCallTree.filter(call => !isFinishedToolStatus(call.status)),
  }), [toolCallTree, config?.show_full_tool_output]);

  const batch = React.useMemo(() => config?.show_full_tool_output ? undefined : findActiveBatch(messages, toolCallTree),
    [messages, toolCallTree, config?.show_full_tool_output]);
  // The bar goes first so a call with details keeps priority when rows are scarce.
  const liveRows = React.useMemo(() => {
    if (!batch) return runningToolCalls;
    const batched = new Set(batch.calls.filter(call => !needsOwnRow(call)).map(call => call.id));
    return [batch, ...runningToolCalls.filter(call => !batched.has(call.id))];
  }, [batch, runningToolCalls]);

  // Build completed timeline (messages + completed tools + compaction notices)
  // Relies on React's memoization + AppContext ref equality for efficient updates
  const completedTimeline = React.useMemo(() => {
    const timeline: TimelineItem[] = [];

    // Add all messages (except tool/system role messages and empty assistant messages)
    messages.forEach((message, index) => {
      if (isModelOnlyMessage(message)) return;

      // Skip interjection messages that are nested under tool calls (non-root parentId)
      // Interjections to main agent (parentId: 'root' or undefined) should appear in main conversation
      if (message.metadata?.isInterjection === true
          && message.metadata?.parentId
          && message.metadata?.parentId !== 'root') {
        return;
      }

      // Skip assistant messages that only have tool_calls and no content
      if (message.role === 'assistant' && message.tool_calls && !message.content && !message.thinking) {
        return;
      }

      timeline.push({
        type: 'message',
        message,
        index,
        timestamp: (message as any).timestamp || 0,
      });
    });

    completedToolCalls.forEach((toolCall) => {
      timeline.push({
        type: 'toolCall',
        toolCall,
        timestamp: toolCall.startTime,
      });
    });


    // Add compaction notices (only top-level ones without parentId)
    compactionNotices.forEach((notice) => {
      // Skip notices that are nested under a tool call
      if (notice.parentId) {
        return;
      }

      timeline.push({
        type: 'compactionNotice',
        notice,
        timestamp: notice.timestamp,
      });
    });

    // Add rewind notices
    rewindNotices.forEach((notice) => {
      timeline.push({
        type: 'rewindNotice',
        notice,
        timestamp: notice.timestamp,
      });
    });

    // Only durable notices enter the timeline.
    statusMessages.forEach((statusMsg) => {
      timeline.push({
        type: 'statusMessage',
        statusMessage: statusMsg,
        timestamp: statusMsg.timestamp,
      });
    });

    timeline.sort((a, b) => a.timestamp - b.timestamp);

    const recoveredFailures = findRecoveredFailures<NonToolCallTimelineItem>(timeline, startsTurn);
    // Routine calls stay in the progress row until their batch finishes.
    const inBatch = new Set(batch?.calls.filter(call => canGroupToolCall(call, recoveredFailures)).map(call => call.id));
    const visible = inBatch.size
      ? timeline.filter(item => item.type !== 'toolCall' || !inBatch.has(item.toolCall.id)) : timeline;
    const items = config?.show_thinking_in_chat ? visible : combineThoughts(visible, recoveredFailures);
    const grouped = groupToolCallTimeline<NonToolCallTimelineItem>(items, {
      disabled: config?.show_full_tool_output === true,
      recoveredFailures,
    });
    const summary = grouped.pendingSummary;
    if (summary) grouped.items.push({ type: 'toolCallSummary', summary, timestamp: summary.startTime });
    return grouped.items;
  }, [messages, completedToolCalls, batch, compactionNotices, rewindNotices, statusMessages,
    config?.show_full_tool_output, config?.show_thinking_in_chat]);

  const searchEntry = React.useCallback(
    (entry: TimelineEntry) => searchableText(entry, config?.show_full_tool_output),
    [config?.show_full_tool_output],
  );
  const completedEntries = React.useMemo(() => {
    const previews = planImagePreviews(completedTimeline.map(imageSource));
    return completedTimeline.map((item, index): TimelineEntry => ({
      key: (item.type === 'message' && item.message.id && streamedKeys?.get(item.message.id)) || timelineItemKey(item),
      item, spacingBefore: index > 0, previews: previews.get(timelineItemKey(item)),
    }));
  }, [completedTimeline, streamedKeys]);

  // Text sent alongside an approval request is discarded, so it is not shown.
  const awaitingUser = runningToolCalls.some(call => call.status === 'awaiting_user');
  const streamingText = React.useMemo(() => awaitingUser || !streamingContent ? '' : presentableMarkdown(streamingContent).trim(),
    [awaitingUser, streamingContent]);
  const entries = React.useMemo((): TimelineEntry[] => streamingText ? [...completedEntries, {
    key: streamingKey, spacingBefore: completedEntries.length > 0,
    item: { type: 'message', streaming: true, message: { role: 'assistant', content: streamingText }, index: -1, timestamp: 0 },
  }] : completedEntries, [completedEntries, streamingText, streamingKey]);
  const holdToolSlot = isThinking && !streamingText && isBetweenToolCalls(messages, toolCallTree);

  const renderCompletedItem = React.useCallback((entry: TimelineEntry) => {
    const divider = createDivider(terminalWidth - LAYOUT.MESSAGE_INDENT);
    const item = entry.item;
    const spacing = { marginTop: entry.spacingBefore ? 1 : 0 };
    const previews = entry.previews && (
      <ImageStrip {...entry.previews} width={Math.max(1, terminalWidth - 2)} paddingLeft={2} marginTop={1}/>
    );

    if (item.type === 'message') {
        const isUser = item.message.role === 'user';
        const indent = isUser ? 0 : LAYOUT.MESSAGE_INDENT;
        const messagePadding = isUser ? {} : { paddingLeft: indent };
        return (
          <Box {...spacing} {...messagePadding}>
            <ErrorBoundary label={`message-${item.message.id || item.index}`}>
              <MessageDisplay
                message={item.message}
                config={config}
                currentAgent={currentAgent}
                width={Math.max(1, terminalWidth - indent)}
                streaming={item.streaming}
              />
            </ErrorBoundary>
          </Box>
        );
    } else if (item.type === 'toolCall') {
        return (
          <Box key={`tool-${item.toolCall.id}`} {...spacing} flexDirection="column" paddingLeft={2} width={terminalWidth}>
            <ErrorBoundary label={`tool-${item.toolCall.id}`}>
              {renderToolCallTree(
                item.toolCall,
                0,
                config,
                compactionNotices,
                Math.max(1, terminalWidth - 2),
                onToggleToolCall,
              )}
              {previews}
            </ErrorBoundary>
          </Box>
        );
    } else if (item.type === 'toolCallSummary') {
        return (
          <Box key={`tool-${item.summary.calls[0]!.id}`} {...spacing} flexDirection="column" paddingLeft={2}>
            <ErrorBoundary label={`tool-${item.summary.calls[0]!.id}`}>
              <ToolCallSummaryDisplay summary={item.summary} />
              {previews}
            </ErrorBoundary>
          </Box>
        );
    } else if (item.type === 'compactionNotice') {
        return (
          <Box key={`compaction-${item.notice.id}`} flexDirection="column" {...spacing} paddingLeft={2}>
            <Box><Text dimColor>{divider}</Text></Box>
            <Box>
              <Text bold>Conversation compacted</Text>
              <Text dimColor> · Removed earlier messages to free context</Text>
            </Box>
            <Box><Text dimColor>{divider}</Text></Box>
          </Box>
        );
    } else if (item.type === 'rewindNotice') {
        const hasRestoredFiles = item.notice.restoredFiles && item.notice.restoredFiles.length > 0;
        const hasFailedRestorations = item.notice.failedRestorations && item.notice.failedRestorations.length > 0;

        return (
          <Box key={`rewind-${item.notice.id}`} flexDirection="column" {...spacing} paddingLeft={2}>
            <Box><Text dimColor>{divider}</Text></Box>
            <Box>
              <Text bold>Conversation rewound</Text>
              <Text dimColor> · Returned to message #{item.notice.targetMessageIndex + 1}</Text>
            </Box>
            {hasRestoredFiles && (
              <Box marginLeft={2} flexDirection="column">
                <Text>Restored {plural(item.notice.restoredFiles!.length, 'file')}</Text>
                {item.notice.restoredFiles!.map((file, idx) => (
                  <Box key={`restored-${idx}`} marginLeft={2}>
                    <Text dimColor>{GLYPHS.bullet} {displayPath(file)}</Text>
                  </Box>
                ))}
              </Box>
            )}
            {hasFailedRestorations && (
              <Box marginLeft={2} flexDirection="column">
                <Text {...theme.danger}>Could not restore</Text>
                {item.notice.failedRestorations!.map((failure, idx) => (
                  <Box key={`failed-${idx}`} marginLeft={2}>
                    <Text dimColor>{GLYPHS.bullet} {failure}</Text>
                  </Box>
                ))}
              </Box>
            )}
            <Box><Text dimColor>{divider}</Text></Box>
          </Box>
        );
    } else if (item.type === 'statusMessage') {
        return (
          <Box key={`status-${item.statusMessage.id}`} {...spacing} paddingLeft={2}>
            <Text {...theme[getNoticeRole(item.statusMessage.severity)]}>{item.statusMessage.message}</Text>
          </Box>
        );
    }
    return null;
  }, [terminalWidth, config, currentAgent, compactionNotices, onToggleToolCall, theme]);

  return (
    <Box flexDirection="column">
      {/* Header - only show when no messages */}
      {messages.length === 0 && (
        <Box flexDirection="column" paddingLeft={1} marginTop={rows >= 18 ? 1 : 0}>
          <Text wrap="truncate-end">
            <Text {...theme.accent} bold>( o)&gt;  Ally</Text>
            <Text dimColor> v{packageJson.version}   /   </Text>
            <Text bold>{basename(process.cwd()) || process.cwd()}</Text>
            {gitBranch && <Text dimColor> · {gitBranch}</Text>}
          </Text>
          <Text dimColor>{truncateMiddle(homePath(process.cwd()), terminalWidth - 1)}</Text>
          {((totalPluginCount ?? 0) > 0 || (totalMcpCount ?? 0) > 0) && (
            <Text dimColor>
              {(totalPluginCount ?? 0) > 0 ? `${activePluginCount ?? 0}/${totalPluginCount} plugins` : ''}
              {(totalPluginCount ?? 0) > 0 && (totalMcpCount ?? 0) > 0 ? ' · ' : ''}
              {(totalMcpCount ?? 0) > 0 ? `${activeMcpCount ?? 0}/${totalMcpCount} MCP` : ''}
            </Text>
          )}
          {rows >= 18 && terminalWidth >= 56 && (
            <Box marginTop={1}>
              <Text wrap="truncate-end">
                <Text {...theme.accent}>/resume</Text><Text dimColor> open a session    </Text>
                <Text {...theme.accent}>/model</Text><Text dimColor> switch models    </Text>
                <Text {...theme.accent}>/help</Text>
              </Text>
            </Box>
          )}
          {startupNotices.map((notice, index) => (
            <Text key={`startup-notice-${index}`} dimColor>{notice}</Text>
          ))}
        </Box>
      )}

      <TranscriptViewport key={staticRemountKey} entries={entries} width={terminalWidth}
        renderItem={renderCompletedItem} searchableText={searchEntry}>
        <ActiveContent
          runningToolCalls={liveRows}
          spacingBefore={entries.length > 0}
          holdSlot={holdToolSlot}
          config={config}
          compactionNotices={compactionNotices}
          width={terminalWidth}
          onToggleToolCall={onToggleToolCall}
        />
      </TranscriptViewport>
    </Box>
  );
};

export const ConversationView = React.memo(ConversationViewComponent);
