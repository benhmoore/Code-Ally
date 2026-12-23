/**
 * ToolCallDisplay Component - Renders tool calls with threading
 *
 * Features:
 * - Threaded display with indentation for nested calls
 * - Real-time duration tracking
 * - Params preview
 * - Support for parallel execution
 * - Displays user interjections nested under running tool calls
 */

import React from 'react';
import { isModelOnlyToolOutput } from '@utils/toolResultContent.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { Box, Text } from 'ink';
import { ToolCallState } from '@shared/index.js';
import type { ToolCallTreeNode } from '@shared/index.js';
import { CompactionNotice } from '../contexts/AppContext.js';
import { basename } from 'node:path';
import { DiffDisplay, diffSettings, EditCounts } from './DiffDisplay.js';
import { formatDuration } from '../utils/timeUtils.js';
import { getOutcomeLabel, getStatusGlyph, getStatusRole } from '../utils/statusUtils.js';
import { formatDisplayName } from '../utils/uiHelpers.js';
import { TEXT_LIMITS, isAgentDelegationTool, UI_DELAYS, BUFFER_SIZES } from '@config/constants.js';
import { hint, hintText } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { ProgressIndicator } from './ProgressIndicator.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { defaultSubtextFilePath, type BaseTool } from '@tools/BaseTool.js';
import { linkFileNameIn, terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { resolveToolVisibility } from '../utils/toolVisibility.js';
import { Clickable } from './Clickable.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { getToolCallTiming } from '@utils/toolTiming.js';
import { commandSummary, permissionDecisionText } from '../utils/permissionPresentation.js';

/** Rows of a `!` command's output that show without being asked for. */
const USER_COMMAND_ROWS = 12;
const DETAILS_HINT = hintText(hint('app', 'details', 'shows all'));

interface ToolCallDisplayProps {
  /** Tool call to display */
  toolCall: ToolCallTreeNode;
  /** Indentation level (0 = root) */
  level?: number;
  /** Config for output display preferences */
  config?: any;
  /** Compaction notices to check for nested notices */
  compactionNotices?: CompactionNotice[];
  /** Available width after the conversation-level indent. */
  width?: number;
  /** Open or close the call; present only while the row is in the live region. */
  onToggle?: (id: string) => void;
}

/**
 * Format arguments for preview - shows all parameters with truncated values
 *
 * @param args Tool arguments
 * @param toolName Tool name (used to get parameter filtering from tool instance)
 */
function formatArgsPreview(args: any, toolName?: string): string {
  if (!args || typeof args !== 'object') {
    return String(args);
  }

  const keys = Object.keys(args);
  if (keys.length === 0) {
    return '';
  }

  // Get parameters to filter from tool instance
  let paramsToFilter: Set<string> = new Set(['description']); // Default fallback

  if (toolName) {
    try {
      const registry = ServiceRegistry.getInstance();
      const toolManager = registry.get('tool_manager');

      if (toolManager) {
        const tool = toolManager.getTool(toolName);
        if (tool && typeof tool.getSubtextParameters === 'function') {
          const subtextParams = tool.getSubtextParameters();
          paramsToFilter = new Set(subtextParams);
        }
      }
    } catch (error) {
      // ServiceRegistry not available (e.g., in tests) - use default fallback
    }



  }

  // Filter out parameters shown in subtext or elsewhere
  if (toolName === 'bash') paramsToFilter.add('command');
  const filteredKeys = keys.filter(k => !paramsToFilter.has(k));

  if (filteredKeys.length === 0) {
    return '';
  }

  // Format each parameter as "key=value", truncating long values
  const formattedArgs = filteredKeys.map(key => {
    const value = args[key];
    let strValue: string;

    // Format the value based on type
    if (typeof value === 'string') {
      strValue = `"${value}"`;
    } else if (Array.isArray(value)) {
      try {
        strValue = JSON.stringify(value);
      } catch {
        strValue = '[Circular]';
      }
    } else if (typeof value === 'object' && value !== null) {
      try {
        strValue = JSON.stringify(value);
      } catch {
        strValue = '[Circular]';
      }
    } else {
      strValue = String(value);
    }

    // Truncate if too long
    if (strValue.length > TEXT_LIMITS.TOOL_PARAM_VALUE_MAX) {
      strValue = `${strValue.slice(0, TEXT_LIMITS.TOOL_PARAM_VALUE_MAX - 1)}…`;
    }

    return `${key}=${strValue}`;
  });

  return formattedArgs.join(', ');
}

/**
 * Extract subtext for display - shown dimmed after tool name
 * Returns the most relevant contextual information for the tool call
 *
 * Uses tool's formatSubtext() method if available, otherwise falls back to description parameter.
 *
 * @param toolCall - Tool call state
 * @param toolName - Internal tool name (not display name)
 * @param isAgentTool - Whether this is an agent delegation tool (skips truncation)
 * @returns Truncated subtext string or empty string
 */
/**
 * The registered tool instance behind a tool call, or undefined when the
 * registry is unavailable (e.g., in tests) so callers fall back to legacy logic.
 */
function lookupTool(toolName: string): BaseTool | undefined {
  try {
    return ServiceRegistry.getInstance().get('tool_manager')?.getTool(toolName);
  } catch {
    return undefined;
  }
}

/**
 * The file a tool call's subtext refers to, for linking its name.
 */
function extractSubtextFilePath(toolCall: ToolCallState, toolName: string): string | null {
  const args = toolCall.arguments;
  if (!args || typeof args !== 'object') {
    return null;
  }
  const tool = lookupTool(toolName);
  return tool ? tool.subtextFilePath(args) : defaultSubtextFilePath(args);
}

function extractSubtext(toolCall: ToolCallState, toolName: string, isAgentTool: boolean = false): string {
  const args = toolCall.arguments;
  if (!args || typeof args !== 'object') {
    return '';
  }

  if (toolName === 'bash') {
    const summary = commandSummary(toolCall.permissionDecision?.explanation);
    if (summary) return args.run_in_background ? `${summary} · background` : summary;
    if (toolCall.status === 'pending' || toolCall.status === 'validating') return '';
  }

  let subtext = '';

  // Pass result to formatSubtext if available (for tools that need post-execution data)
  const tool = lookupTool(toolName);
  if (tool && typeof tool.formatSubtext === 'function') {
    const formatted = tool.formatSubtext(args, toolCall.result);
    if (formatted) {
      subtext = formatted;
    }
  }

  // Fallback to legacy logic if tool-based formatting didn't produce a result
  if (!subtext) {
    // Agent tools: Use task_prompt
    if (toolName === 'agent') {
      subtext = args.task_prompt || '';
    }
    // All other tools: Use description if provided
    else if (args.description) {
      subtext = args.description;
    }
  }

  // Truncate to reasonable length (80 chars) - but not for agent tools
  // Agent tools display subtext on separate lines, so they can show full text
  if (!isAgentTool && subtext.length > 80) {
    subtext = `${subtext.slice(0, 79)}…`;
  }

  return subtext;
}

function toolDisplayName(toolCall: ToolCallState): string {
  if (toolCall.mcp) return toolCall.mcp.label;
  if (toolCall.toolName === 'agent') return toolCall.arguments?.read_only ? 'Read-only agent' : 'Agent';
  if (isAgentDelegationTool(toolCall.toolName)) return formatDisplayName(toolCall.toolName);
  return lookupTool(toolCall.toolName)?.displayName || formatDisplayName(toolCall.toolName);
}

/** Name and context of a call for single-line summaries. */
export function toolCallLabel(toolCall: ToolCallState): { name: string; detail: string } {
  return {
    name: toolDisplayName(toolCall),
    detail: stripAnsi(extractSubtext(toolCall, toolCall.toolName)).replace(/\s+/g, ' ').trim(),
  };
}

/** Physical prompt-preview rows, bounded while an agent is active. */
export function agentPreviewLines(toolCall: ToolCallTreeNode, width: number, level = 0): string[] {
  if (!isAgentDelegationTool(toolCall.toolName)) return [];
  const prompt = toolCall.toolName === 'sessions' ? toolCall.arguments?.task : extractSubtext(toolCall, toolCall.toolName, true);
  if (typeof prompt !== 'string' || !prompt) return [];
  const subtext = stripAnsi(prompt);
  const running = toolCall.status === 'pending' || toolCall.status === 'validating' || toolCall.status === 'executing';
  const lines = subtext.split('\n');
  const limit = running && toolCall.expanded === true && !(toolCall.children?.length) ? 5 : 1;
  return lines.slice(0, limit).map((line, index) => truncateAnsiToWidth(
    index === limit - 1 && lines.length > limit ? `${line} …` : line,
    Math.max(1, width - level * 4 - 6)
  ));
}


/**
 * Determine if a child tool should be shown based on parent state and config
 * Exported for testing
 */
export function shouldShowChildTool(
  _child: ToolCallState,
  parentCollapsed: boolean | undefined,
  _parentHideOutput: boolean | undefined,
  config?: any
): boolean {
  // Override: always show if user enabled full output
  if (config?.show_full_tool_output) {
    return true;
  }

  // All child tools (agent and non-agent) are visible unless parent is collapsed
  // hideOutput only affects the output TEXT, not child tool visibility
  return !parentCollapsed;
}

/**
 * ToolCallDisplay Component (Internal)
 */
const ToolCallDisplayComponent: React.FC<ToolCallDisplayProps> = ({
  toolCall,
  level = 0,
  config,
  compactionNotices = [],
  width,
  onToggle,
}) => {
  const contentWidth = useContentWidth();
  const theme = useTheme();
  const marks = useCopyMarks();
  const decision = toolCall.permissionDecision;
  const permissionAudit = toolCall.status === 'success' && decision?.verdict === 'ask'
    && decision.source !== 'shadow' && !config?.show_full_tool_output && !toolCall.expanded
    ? undefined : permissionDecisionText(decision);
  const visibility = resolveToolVisibility(toolCall, config);

  const compactMcp = toolCall.status === 'success' && !visibility.fullOutput
    ? toolCall.mcp : undefined;

  const interjections = toolCall.interjections ?? [];
  const acknowledgments = toolCall.acknowledgments ?? [];

  // Calculate execution duration (no live updates - just shows duration at render time).
  // Pre-execution validation and permission time are intentionally excluded.
  const duration = getToolCallTiming(toolCall).executionMs;
  const durationStr = formatDuration(duration);

  // Check if this is an agent delegation
  const isAgentDelegation = isAgentDelegationTool(toolCall.toolName);
  const showAgentDetails = isAgentDelegation && (toolCall.expanded === true || config?.show_full_tool_output === true);
  const compactAgent = isAgentDelegation && toolCall.expanded === undefined && visibility.collapsed;
  const taskLabel = isAgentDelegation && (toolCall.arguments?.description || toolCall.arguments?.task_prompt || toolCall.arguments?.task);

  const displayName = toolDisplayName(toolCall);

  // Format arguments
  const argsPreview = formatArgsPreview(toolCall.arguments, toolCall.toolName);

  // Extract subtext for display (pass isAgentDelegation to prevent truncation in extractSubtext)
  // We'll handle truncation for completed agents separately in the rendering
  const edit = toolCall.status === 'success' && !visibility.fullOutput && config?.diff_display_enabled !== false
    ? toolCall.diffPreview : undefined;
  const editedFiles = edit?.fileCount ?? 1;
  const subtext = compactMcp ? compactMcp.summary : edit ? editedFiles > 1 ? plural(editedFiles, 'file') : basename(edit.filePath)
    : toolCall.toolName === 'tool-search' && toolCall.status === 'success' && toolCall.output
      ? '' : extractSubtext(toolCall, toolCall.toolName, isAgentDelegation);

  const hyperlinks = terminalHyperlinksEnabled(config);
  const subtextFilePath = hyperlinks && !compactMcp && editedFiles === 1 ? edit?.filePath ?? extractSubtextFilePath(toolCall, toolCall.toolName) : null;
  const linkedSubtext = subtextFilePath ? linkFileNameIn(subtext, subtextFilePath) : subtext;

  // Extract thoroughness for agent delegation tools
  const thoroughness = isAgentDelegation ? toolCall.arguments?.thoroughness : null;
  // Long provider-qualified IDs must leave room for the task label.
  const agentModel = isAgentDelegation && toolCall.agentModel
    ? truncateAnsiToWidth(stripAnsi(toolCall.agentModel), Math.max(12, Math.floor((width ?? contentWidth) / 2)))
    : undefined;

  // Indent based on level
  const indent = '    '.repeat(level);

  const outcome = getOutcomeLabel(toolCall);
  // The outcome and the name stay whole and the rest of the row gives way.
  const nameWidth = Math.max(1, (width ?? contentWidth) - visibleLength(`${indent}  ${outcome ? `${outcome} · ` : ''}`));
  const statusRole = getStatusRole(toolCall.status);
  const statusStyle = statusRole && theme[statusRole];

  // Tool-use count for the collapsed agent summary. Sub-agent tool calls are
  // stream-isolated and never ingested, so for agent delegations the authoritative
  // count comes from AGENT_END (toolUseCount); non-agent tools still use child count.
  const toolCallCount = (isAgentDelegation ? toolCall.toolUseCount : undefined) ?? toolCall.totalChildCount ?? 0;

  // Trim all leading/trailing whitespace from output for clean display
  // What the user ran themselves was run to be read.
  const briefOutput = toolCall.userCommand && !visibility.fullOutput && toolCall.expanded !== false;
  const trimmedOutput = !(visibility.showOutput || briefOutput) || isModelOnlyToolOutput(toolCall.toolName) ? undefined
    : toolCall.mcp && toolCall.output ? stripAnsi(toolCall.output).trim() : toolCall.output?.trim();

  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      {/* The header row opens or closes the call when clicked */}
      <Clickable flexShrink={0} onPress={onToggle && (() => onToggle(toolCall.id))}>
        {/* Indentation */}
        <Text>{indent}</Text>

        <Box flexShrink={0}>
          {toolCall.status === 'executing' ? <ProgressIndicator/> : <Text {...statusStyle}>{getStatusGlyph(toolCall.status)}</Text>}
          <Text> </Text>
        </Box>
        {outcome && <Box flexShrink={0}><Text {...statusStyle}>{outcome} · </Text></Box>}

        {/* Tool name (or agent name for agent tool) - hidden if hideToolName is true */}
        {!toolCall.hideToolName && (
          <Box flexShrink={0} maxWidth={nameWidth}>
            <Text {...statusStyle} bold={level === 0} wrap="truncate-end">
              {displayName}
            </Text>
          </Box>
        )}

        {/* When hideToolName is true, show subtext as the main content */}
        {toolCall.hideToolName && subtext && (
          <Text {...statusStyle}>{linkedSubtext}</Text>
        )}

        {!toolCall.hideToolName && !showAgentDetails && typeof taskLabel === 'string' && (
          <Text dimColor wrap="truncate-end"> · {truncateAnsiToWidth(stripAnsi(taskLabel).trim().replace(/\s+/g, ' '), TEXT_LIMITS.DESCRIPTION_MAX)}</Text>
        )}

        {/* Model chosen for the delegation; the label shrinks before it does */}
        {!toolCall.hideToolName && agentModel && (
          <Box flexShrink={0}><Text dimColor> · {agentModel}</Text></Box>
        )}

        {/* Thoroughness - show for agent delegations */}
        {!toolCall.hideToolName && showAgentDetails && thoroughness && (
          <Text dimColor> · {thoroughness}</Text>
        )}

        {/* Compacting indicator - only show when agent is compacting */}
        {!toolCall.hideToolName && isAgentDelegation && toolCall.isCompacting && (
          <Text dimColor> · compacting</Text>
        )}

        {/* Subtext - contextual information (not shown inline for agents or when hideToolName) */}
        {!toolCall.hideToolName && subtext && !isAgentDelegation && (
          <Text dimColor wrap="truncate-end"> · {linkedSubtext}</Text>
        )}

        {edit && <EditCounts preview={edit}/>}

        {/* Arguments preview - only show if config enabled and not hideToolName */}
        {!toolCall.hideToolName && argsPreview && config?.show_tool_parameters_in_chat && (
          <Text dimColor> ({argsPreview})</Text>
        )}

        {/* An agent call returns at launch, so its own duration says nothing about the task. */}
        {!toolCall.hideToolName && toolCall.toolName !== 'agent' && (isAgentDelegation ? showAgentDetails : duration > UI_DELAYS.TOOL_DURATION_DISPLAY_THRESHOLD) && (
          <Text dimColor> · {durationStr}</Text>
        )}
      </Clickable>

      {toolCall.mcp?.warning && (
        <Box paddingLeft={indent.length + 2}>
          <Text {...theme.warning}>{toolCall.mcp.warning}</Text>
        </Box>
      )}

      {permissionAudit && (
        <Box paddingLeft={indent.length + 2}>
          <Text dimColor wrap="truncate-end">{permissionAudit}</Text>
        </Box>
      )}

      {/* Prompt previews use bounded physical rows. */}
      {showAgentDetails && agentPreviewLines(toolCall, width ?? contentWidth, level).map((line, index) => (
        <Box key={index} flexShrink={0}>
          <Text>{indent}    </Text>
          <Text {...theme.accent}>{index === 0 ? `${GLYPHS.child} ` : '  '}</Text>
          <Text>{line}</Text>
        </Box>
      ))}

      {showAgentDetails && toolCall.thinking && toolCall.thinkingStartTime && toolCall.thinkingEndTime && (
        <Box>
          <Text>{indent}    </Text>
          <Text dimColor italic>
            {GLYPHS.thought} Thought for {formatDuration(toolCall.thinkingEndTime - toolCall.thinkingStartTime)}
          </Text>
        </Box>
      )}

      {/* A skipped check may need the user's config fixed. Failed checks are the model's to fix. */}
      {toolCall.result?.file_check?.skipped ? (
        <Text {...theme.warning} wrap="truncate-end">{indent}    File check skipped · {stripAnsi(String(toolCall.result.file_check.skipped)).replace(/\s+/g, ' ')}</Text>
      ) : visibility.fullOutput && toolCall.result?.file_check?.passed === false && (
        <Text {...theme.danger} wrap="truncate-end">{indent}    File check failed{toolCall.result.file_check.errors?.[0]?.message
          ? ' · ' + stripAnsi(String(toolCall.result.file_check.errors[0].message)).replace(/\s+/g, ' ') : ''}</Text>
      )}
      {!edit && (toolCall.status !== 'awaiting_user' || toolCall.expanded || config?.show_full_tool_output)
        && !visibility.collapsed && toolCall.diffPreview && config?.diff_display_enabled !== false && (
        <Box flexDirection="column" paddingLeft={indent.length + 4}>
          <DiffDisplay
            {...diffSettings(config)}
            patch={toolCall.diffPreview.patch}
            tooLarge={toolCall.diffPreview.tooLarge}
            oldContent={toolCall.diffPreview.oldContent}
            newContent={toolCall.diffPreview.newContent}
            filePath={toolCall.diffPreview.filePath}
            fileCount={toolCall.diffPreview.fileCount}
            maxLinesPerHunk={10}
            editsCount={toolCall.diffPreview.editsCount}
            reservedColumns={indent.length + 6}
            hyperlinks={hyperlinks}
          />
        </Box>
      )}

      {/* Raw results are only formatted when details are visible. */}
      {(() => {
        if (!trimmedOutput) return null;
        const allLines = trimmedOutput.split('\n');
        const cut = briefOutput ? allLines.length - USER_COMMAND_ROWS : 0;
        const outputLines = cut > 0 ? allLines.slice(0, USER_COMMAND_ROWS) : allLines;

        // Helper to render a line, with special handling for "Question → Answer" format
        const renderLine = (line: string, idx: number, isFirst: boolean) => {
          const arrowMatch = line.match(/^(.+?) → (.+)$/);
          if (arrowMatch) {
            // Render question dimmed, answer bold
            return (
              <Box key={idx}>
                {isFirst ? (
                  <>
                    <Text>{indent}    </Text>
                    <Text dimColor>{GLYPHS.child} </Text>
                  </>
                ) : (
                  <Text>{indent}      </Text>
                )}
                <Text dimColor>{arrowMatch[1]} → </Text>
                <Text bold>{arrowMatch[2]}</Text>
              </Box>
            );
          }
          // Default rendering
          return (
            <Box key={idx}>
              {isFirst ? (
                <>
                  <Text>{indent}    </Text>
                  <Text dimColor>{marks.decoration(`${GLYPHS.child} `)}</Text>
                </>
              ) : (
                <Text>{marks.decoration(`${indent}      `)}</Text>
              )}
              <Text dimColor>{marks.line(line)}</Text>
            </Box>
          );
        };

        return (
          <Box flexDirection="column">
            {outputLines.map((line, idx) => renderLine(line, idx, idx === 0))}
            {cut > 0 && <Text {...theme.muted}>{marks.decoration(`${indent}      ↓ ${cut} more · ${DETAILS_HINT}`)}</Text>}
          </Box>
        );
      })()}

      {/* Error output */}
      {/* For linked plugins (dev mode), always show errors - overrides all other settings */}
      {(() => {
        if (visibility.collapsed || !toolCall.error || toolCall.status === 'awaiting_user') return null;
        const errorMessage = stripAnsi(toolCall.result?.error ?? toolCall.error);
        // For linked plugins, show last N lines; otherwise truncate to first line
        const isLinked = toolCall.isLinkedPlugin;
        const allLines = errorMessage.split('\n');
        const firstLine = allLines[0] || 'Unknown error';

        let displayLines: string[];
        let needsHint = false;

        if (toolCall.expanded || visibility.fullOutput) {
          displayLines = allLines;
        } else if (isLinked) {
          // Show last N lines for linked plugins (dev mode)
          if (allLines.length > BUFFER_SIZES.LINKED_PLUGIN_ERROR_LINES) {
            displayLines = allLines.slice(-BUFFER_SIZES.LINKED_PLUGIN_ERROR_LINES);
            needsHint = true;
          } else {
            displayLines = allLines;
          }
        } else {
          // Truncate to first 60 chars for regular plugins
          const truncated = firstLine.slice(0, TEXT_LIMITS.ERROR_DISPLAY_MAX);
          const needsTruncation = allLines.length > 1 || errorMessage.length > TEXT_LIMITS.ERROR_DISPLAY_MAX;
          displayLines = [truncated + (needsTruncation ? '…' : '')];
          needsHint = needsTruncation;
        }

        return (
          <Box flexDirection="column">
            <Box paddingLeft={indent.length + 4} flexDirection="column">
              {displayLines.map((line, i) => (
                <Text key={i} {...statusStyle}>
                  {line}
                </Text>
              ))}
            </Box>
            {needsHint && toolCall.status === 'error' && (
              <Box paddingLeft={indent.length + 4}>
                <Text dimColor>
                  {isLinked ? 'Full error: /debug dump' : 'Full error: /debug errors'}
                </Text>
              </Box>
            )}
          </Box>
        );
      })()}

      {/* Nested content: interleaved tool calls, interjections, and compaction notices sorted by timestamp */}
      {/* Render if: has interjections, has compaction notices, not collapsed, or show_full_tool_output enabled */}
      {(compactAgent || interjections.length > 0 || compactionNotices.some(n => n.parentId === toolCall.id) || visibility.showChildren) && (() => {
        // Build combined list of children, interjections, and compaction notices
        type NestedItem =
          | { type: 'toolCall'; data: ToolCallState; timestamp: number }
          | { type: 'interjection'; data: { message: string; timestamp: number }; timestamp: number }
          | { type: 'compactionNotice'; data: CompactionNotice; timestamp: number };

        const items: NestedItem[] = [];

        // Add nested tool calls with conditional visibility
        if (toolCall.children) {
          toolCall.children.forEach(child => {
            // An agent's default compact view must still expose pending decisions and failures.
            const needsAttention = child.status === 'awaiting_user' || child.status === 'error' || child.status === 'denied';
            if ((compactAgent && needsAttention) || shouldShowChildTool(child, visibility.collapsed, toolCall.hideOutput, config)) {
              items.push({
                type: 'toolCall',
                data: child,
                timestamp: child.startTime
              });
            }
          });
        }

        // Always add interjections (even if hideOutput is true)
        interjections.forEach(interjection => {
          items.push({
            type: 'interjection',
            data: interjection,
            timestamp: interjection.timestamp
          });
        });

        // Add compaction notices for this tool call (visibility handled by final truncation)
        if (visibility.showChildren) {
          compactionNotices
            .filter(notice => notice.parentId === toolCall.id)
            .forEach(notice => {
              items.push({
                type: 'compactionNotice',
                data: notice,
                timestamp: notice.timestamp
              });
            });
        }

        // Sort by timestamp
        items.sort((a, b) => a.timestamp - b.timestamp);

        // For agent delegations: limit tool calls + compaction notices
        // Interjections are always shown (they don't count toward the limit)
        if (isAgentDelegation && !compactAgent && !showAgentDetails) {
          const interjectionItems = items.filter(i => i.type === 'interjection');
          const otherItems = items.filter(i => i.type !== 'interjection');


          const itemLimit = BUFFER_SIZES.TOP_ITEMS_PREVIEW;
          if (otherItems.length > itemLimit) {
            const truncated = otherItems.slice(-itemLimit);
            items.length = 0;
            items.push(...truncated, ...interjectionItems);
            items.sort((a, b) => a.timestamp - b.timestamp);
          }
        }

        // Don't render anything if no items to show
        if (items.length === 0) {
          return null;
        }

        // Render items in order
        return (
          <>
            {items.map((item, idx) => {
              if (item.type === 'interjection') {
                // Find matching acknowledgment for this interjection
                // Match by finding the acknowledgment with timestamp > interjection timestamp
                // and before the next item's timestamp (or now if this is the last item)
                const nextItemTimestamp = items[idx + 1]?.timestamp || Date.now();
                const matchingAck = acknowledgments.find(ack =>
                  ack.timestamp > item.timestamp &&
                  ack.timestamp < nextItemTimestamp
                );

                return (
                  <React.Fragment key={`interjection-${idx}-${item.timestamp}`}>
                    {/* Interjection */}
                    <Box>
                      <Text>{indent}    </Text>
                      <Text {...theme.accent} bold>{GLYPHS.selected} </Text>
                      <Text bold>{item.data.message}</Text>
                    </Box>

                    {/* Acknowledgment (if exists) */}
                    {matchingAck && (
                      <Box>
                        <Text>{indent}    </Text>
                        <Text>{matchingAck.message}</Text>
                      </Box>
                    )}
                  </React.Fragment>
                );
              } else if (item.type === 'compactionNotice') {
                // Compaction notice styled like a completed tool call
                return (
                  <Box key={`compaction-${item.data.id}`}>
                    <Text>{indent}    </Text>
                    <Text>{GLYPHS.done} Compacted</Text>
                  </Box>
                );
              } else {
                // Recursively render nested tool call
                return (
                  <ToolCallDisplay
                    key={item.data.id}
                    toolCall={item.data}
                    level={level + 1}
                    config={config}
                    compactionNotices={compactionNotices}
                    width={width}
                    onToggle={onToggle}
                  />
                );
              }
            })}
          </>
        );
      })()}

      {showAgentDetails && toolCall.status === 'success' && toolCallCount > 0 && (
        <Box>
          <Text>{indent}    </Text>
          <Text dimColor>{plural(toolCallCount, 'tool use')}</Text>
        </Box>
      )}
    </Box>
  );
};

/**
 * Memoized ToolCallDisplay
 *
 * Simplified memoization - Static component now handles completed tools.
 * Only active tools in the dynamic section benefit from this check.
 */
export const ToolCallDisplay = React.memo(ToolCallDisplayComponent);
