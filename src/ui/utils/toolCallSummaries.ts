import type { ToolCallTreeNode } from '@shared/index.js';
import { permissionDecisionText } from './permissionPresentation.js';

export interface ToolCallTimelineItem {
  type: 'toolCall';
  toolCall: ToolCallTreeNode;
  timestamp: number;
}

export interface ToolCallSummary {
  id: string;
  calls: ToolCallTreeNode[];
  text: string;
  descriptions: string[];
  startTime: number;
  endTime?: number;
  stats: ToolCallSummaryStats;
}

export interface ToolCallSummaryStats {
  commands?: number;
  failedCommands?: number;
  edits?: number;
  loadedTools?: number;
  /** Calls per MCP server, by display name. */
  mcpCalls?: Record<string, number>;
  historyPages?: number;
  checkpointPages?: number;
  webSearches?: number;
  webPages?: number;
  searchPatterns: number;
  fileGlobs: number;
  directoriesListed: number;
  treesInspected: number;
  filesRead: number;
  linesRead: number;
}

export interface ToolCallSummaryTimelineItem {
  type: 'toolCallSummary';
  summary: ToolCallSummary;
  timestamp: number;
}

export interface GroupToolCallTimelineOptions {
  disabled?: boolean;
  /** Failed commands to fold in, from findRecoveredFailures. */
  recoveredFailures?: ReadonlySet<string>;
}

const SUMMARIZABLE_CONTEXT_TOOL_NAMES = new Set([
  'read',
  'grep',
  'glob',
  'ls',
  'tree',
  'read-history',
  'read-checkpoint',
  'web-search',
  'web-fetch',
]);
const MAX_DESCRIPTION_LENGTH = 120;
const MAX_DESCRIPTIONS_IN_SUMMARY = 3;

function loadedToolCount(call: ToolCallTreeNode): number | undefined {
  if (call.toolName !== 'tool-search') return;
  if (Array.isArray(call.result?.tools_loaded)) return call.result.tools_loaded.length || undefined;
  const match = /^Loaded ([1-9]\d*) tool/.exec(call.output ?? '');
  return match ? Number(match[1]) : undefined;
}

const operations = new Set(['bash', 'write', 'apply-patch']);

/**
 * Find commands that exited nonzero before the agent started another call in the same turn.
 * Calls that were already running alongside the failure do not count as moving on.
 */
export function findRecoveredFailures<TOther extends { type: string; timestamp: number }>(
  items: readonly (ToolCallTimelineItem | TOther)[],
  startsTurn: (item: TOther) => boolean,
): Set<string> {
  const recovered = new Set<string>();
  let latestStart = -Infinity;
  for (const item of [...items].reverse()) {
    if (!isToolCallTimelineItem(item)) {
      if (startsTurn(item as TOther)) latestStart = -Infinity;
      continue;
    }
    const call = item.toolCall;
    if (isFailedCommand(call) && call.endTime !== undefined && latestStart >= call.endTime) {
      recovered.add(call.id);
    }
    latestStart = Math.max(latestStart, call.startTime);
  }
  return recovered;
}

function isFailedCommand(call: ToolCallTreeNode): boolean {
  return call.toolName === 'bash' && call.status === 'error' && call.error_type === 'command_failed';
}

export function canGroupToolCall(toolCall: ToolCallTreeNode, recoveredFailures?: ReadonlySet<string>): boolean {
  const recovered = recoveredFailures?.has(toolCall.id) === true;
  return (
    (toolCall.status === 'success' || recovered) &&
    !toolCall.expanded &&
    !toolCall.interjections?.length &&
    !toolCall.acknowledgments?.length &&
    (toolCall.mcp ? !toolCall.mcp.warning
      : operations.has(toolCall.toolName) || SUMMARIZABLE_CONTEXT_TOOL_NAMES.has(toolCall.toolName) || loadedToolCount(toolCall) !== undefined) &&
    toolCall.visibleInChat !== false &&
    !toolCall.isTransparent &&
    !toolCall.alwaysShowFullOutput &&
    !toolCall.isLinkedPlugin &&
    (recovered || (!toolCall.error && !toolCall.result?.error && toolCall.result?.success !== false)) &&
    (!toolCall.diffPreview || ['write', 'apply-patch'].includes(toolCall.toolName)) &&
    (toolCall.toolName === 'bash' || !toolCall.result?.warning) &&
    !toolCall.result?.file_check?.skipped &&
    !permissionDecisionText(toolCall.permissionDecision) &&
    !hasVisibleChildren(toolCall)
  );
}

export function summarizeToolCallGroup(calls: ToolCallTreeNode[]): ToolCallSummary {
  if (calls.length === 0) {
    throw new Error('Cannot summarize an empty tool call group');
  }

  const stats = calls.reduce<ToolCallSummaryStats>(
    (acc, call) => {
      if (call.mcp) {
        const server = call.mcp.label.split(' / ')[0]!;
        acc.mcpCalls = { ...acc.mcpCalls, [server]: (acc.mcpCalls?.[server] ?? 0) + 1 };
        return acc;
      }
      switch (call.toolName) {
        case 'bash':
          acc.commands = (acc.commands ?? 0) + 1;
          if (isFailedCommand(call)) acc.failedCommands = (acc.failedCommands ?? 0) + 1;
          break;
        case 'write':
        case 'apply-patch':
          acc.edits = (acc.edits ?? 0) + 1;
          break;
        case 'read-history':
          acc.historyPages = (acc.historyPages ?? 0) + 1;
          break;
        case 'read-checkpoint':
          acc.checkpointPages = (acc.checkpointPages ?? 0) + 1;
          break;
        case 'web-search':
          acc.webSearches = (acc.webSearches ?? 0) + 1;
          break;
        case 'web-fetch':
          acc.webPages = (acc.webPages ?? 0) + 1;
          break;
        case 'tool-search':
          acc.loadedTools = (acc.loadedTools ?? 0) + (loadedToolCount(call) ?? 0);
          break;
        case 'read': {
          acc.filesRead += countReadFiles(call);
          acc.linesRead += numberFrom(call.result?.total_lines);
          break;
        }
        case 'grep':
          acc.searchPatterns += 1;
          break;
        case 'glob':
          acc.fileGlobs += 1;
          break;
        case 'ls':
          acc.directoriesListed += 1;
          break;
        case 'tree':
          acc.treesInspected += countTreePaths(call);
          break;
      }

      return acc;
    },
    {
      searchPatterns: 0,
      fileGlobs: 0,
      directoriesListed: 0,
      treesInspected: 0,
      filesRead: 0,
      linesRead: 0,
    }
  );

  const startTime = Math.min(...calls.map(call => call.startTime));
  const endTimes = calls
    .map(call => call.endTime)
    .filter((endTime): endTime is number => typeof endTime === 'number');
  const endTime = endTimes.length > 0 ? Math.max(...endTimes) : undefined;
  const first = calls[0]!;
  const last = calls[calls.length - 1]!;
  const descriptions = extractGroupDescriptions(calls);
  // A run of one MCP tool can still name it.
  const sameMcpTool = first.mcp && calls.every(call => call.mcp?.label === first.mcp!.label);

  return {
    id: `tool-summary-${first.id}-${last.id}-${calls.length}`,
    calls,
    text: sameMcpTool ? first.mcp!.label + ' · ' + pluralize(calls.length, 'call') : buildSummaryText(stats, descriptions, calls.length),
    descriptions,
    startTime,
    endTime,
    stats,
  };
}

/**
 * Collapse runs of routine completed tool calls into single summary items.
 *
 * A trailing run is returned as `pendingSummary` rather than as an item: it can still
 * absorb further context calls, and callers render already-emitted items into
 * append-only output that cannot be rewritten.
 */
export function groupToolCallTimeline<TOther extends { type: string; timestamp: number }>(
  items: readonly (ToolCallTimelineItem | TOther)[],
  options: GroupToolCallTimelineOptions = {}
): {
  items: Array<ToolCallTimelineItem | ToolCallSummaryTimelineItem | TOther>;
  pendingSummary?: ToolCallSummary;
} {
  if (options.disabled) {
    return { items: [...items] };
  }

  const grouped: Array<ToolCallTimelineItem | ToolCallSummaryTimelineItem | TOther> = [];
  let pendingSummary: ToolCallSummary | undefined;
  let buffer: ToolCallTreeNode[] = [];

  const flushBuffer = (isTrailing: boolean): void => {
    if (buffer.length === 0) {
      return;
    }

    if (buffer.length === 1 && buffer[0] && !isFailedCommand(buffer[0]) &&
        (buffer[0].mcp || operations.has(buffer[0].toolName))) {
      grouped.push({ type: 'toolCall', toolCall: buffer[0], timestamp: buffer[0].startTime });
      buffer = [];
      return;
    }
    const summary = summarizeToolCallGroup(buffer);
    buffer = [];

    if (isTrailing) {
      pendingSummary = summary;
      return;
    }

    grouped.push({
      type: 'toolCallSummary',
      summary,
      timestamp: summary.startTime,
    });
  };

  for (const item of items) {
    if (isToolCallTimelineItem(item) && canGroupToolCall(item.toolCall, options.recoveredFailures)) {
      buffer.push(item.toolCall);
      continue;
    }

    flushBuffer(false);
    grouped.push(item);
  }

  flushBuffer(true);

  return { items: grouped, pendingSummary };
}

function isToolCallTimelineItem(item: { type: string }): item is ToolCallTimelineItem {
  return item.type === 'toolCall';
}

function hasVisibleChildren(toolCall: ToolCallTreeNode): boolean {
  return (toolCall.children ?? []).some(child => child.visibleInChat !== false);
}

function countReadFiles(call: ToolCallTreeNode): number {
  const resultCount = numberFrom(call.result?.files_read);
  if (resultCount > 0) {
    return resultCount;
  }

  const argCount = countValue(call.arguments?.file_path);
  return argCount > 0 ? argCount : 1;
}

function countTreePaths(call: ToolCallTreeNode): number {
  const argCount = countValue(call.arguments?.paths);
  return argCount > 0 ? argCount : 1;
}

function countValue(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }

  return typeof value === 'string' && value.trim().length > 0 ? 1 : 0;
}

function numberFrom(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function extractGroupDescriptions(calls: ToolCallTreeNode[]): string[] {
  const descriptions: string[] = [];
  const seen = new Set<string>();

  for (const call of calls) {
    if (call.toolName === 'tool-search') continue;
    const description = extractDescription(call);
    if (!description) {
      continue;
    }

    const key = description.toLocaleLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    descriptions.push(description);
  }

  return descriptions;
}

function extractDescription(call: ToolCallTreeNode): string | null {
  const description = call.arguments?.description;
  if (typeof description !== 'string') {
    return null;
  }

  const normalized = description.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  if (normalized.length <= MAX_DESCRIPTION_LENGTH) {
    return normalized;
  }

  return `${normalized.slice(0, MAX_DESCRIPTION_LENGTH - 3).trimEnd()}...`;
}

function buildSummaryText(
  stats: ToolCallSummaryStats,
  descriptions: string[],
  callCount: number
): string {
  const countPhrase = buildCountPhrase(stats);

  if (stats.commands || stats.edits || stats.mcpCalls) return ensureSentence(capitalize(countPhrase));
  if (descriptions.length > 0) {
    const descriptionText = formatDescriptionList(descriptions);
    if (callCount > 1 && countPhrase) {
      return `${stripTerminalPunctuation(descriptionText)} (${countPhrase}).`;
    }

    return ensureSentence(descriptionText);
  }

  const text = countPhrase || 'checked context';
  return ensureSentence(capitalize(text));
}

function formatDescriptionList(descriptions: string[]): string {
  const visibleDescriptions = descriptions.slice(0, MAX_DESCRIPTIONS_IN_SUMMARY);
  const remainingCount = descriptions.length - visibleDescriptions.length;
  const text = visibleDescriptions.join('; ');

  if (remainingCount === 0) {
    return text;
  }

  return `${text}; and ${pluralize(remainingCount, 'more context step')}`;
}

/** The failure count as it appears in the summary text, so the view can highlight it. */
export function failedCommandsText(stats: ToolCallSummaryStats): string {
  return stats.failedCommands ? `(${stats.failedCommands} failed)` : '';
}

function buildCountPhrase(stats: ToolCallSummaryStats): string {
  const phrases: string[] = [];

  if (stats.commands) phrases.push(`ran ${pluralize(stats.commands, 'command')} ${failedCommandsText(stats)}`.trimEnd());
  if (stats.edits) phrases.push('made ' + pluralize(stats.edits, 'edit'));
  if (stats.historyPages) phrases.push('read ' + pluralize(stats.historyPages, 'history page'));
  if (stats.checkpointPages) phrases.push('read ' + pluralize(stats.checkpointPages, 'checkpoint page'));
  if (stats.webSearches) phrases.push('made ' + pluralize(stats.webSearches, 'web search', 'web searches'));
  if (stats.webPages) phrases.push('fetched ' + pluralize(stats.webPages, 'web page'));
  if (stats.loadedTools) phrases.push(`loaded ${pluralize(stats.loadedTools, 'tool')}`);
  for (const [server, calls] of Object.entries(stats.mcpCalls ?? {})) {
    phrases.push(`made ${pluralize(calls, `${server} call`)}`);
  }

  if (stats.searchPatterns > 0) {
    phrases.push(`searched for ${pluralize(stats.searchPatterns, 'pattern')}`);
  }

  if (stats.fileGlobs > 0) {
    phrases.push(`matched ${pluralize(stats.fileGlobs, 'glob')}`);
  }

  if (stats.directoriesListed > 0) {
    phrases.push(`listed ${pluralize(stats.directoriesListed, 'directory', 'directories')}`);
  }

  if (stats.treesInspected > 0) {
    phrases.push(`inspected ${pluralize(stats.treesInspected, 'tree')}`);
  }

  if (stats.filesRead > 0) {
    const lineSuffix = stats.linesRead > 0 ? ` (${pluralize(stats.linesRead, 'line')})` : '';
    phrases.push(`read ${pluralize(stats.filesRead, 'file')}${lineSuffix}`);
  }

  return phrases.join(', ');
}

function ensureSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function stripTerminalPunctuation(text: string): string {
  return text.trim().replace(/[.!?]+$/u, '');
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function pluralize(count: number, singular: string, plural: string = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
