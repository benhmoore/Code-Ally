/**
 * AgentFleetView - Live list of background agents below the prompt input
 *
 * Renders a 'main' row plus one row per background agent (status dot, name,
 * elapsed, model, tokens), à la Claude Code's fleet view. The selected agent
 * also shows its current activity or failure. The user reaches it with ↓
 * from the prompt, navigates with ↑/↓, presses Enter to enter an agent's
 * conversation, and Esc to return to main.
 *
 * Display-only: keyboard handling lives in InputPrompt's `fleet` key scope and
 * is driven by the `focused` / `selectedIndex` props (the same pattern as
 * SessionSelector and the other list selectors).
 *
 * The selectable list is [main, ...agents]; selectedIndex 0 === 'main'.
 */

import React from 'react';
import { Box, Text } from 'ink';
import { BackgroundAgentInfo } from '../hooks/useBackgroundAgents.js';
import { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { UI_COLORS } from '../constants/colors.js';
import { formatElapsed } from '../utils/timeUtils.js';
import { TEXT_LIMITS } from '@config/constants.js';
import { KeyboardHintFooter } from './KeyboardHintFooter.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';

export interface AgentFleetViewProps {
  /** Background agents (excludes the implicit 'main' row) */
  agents: BackgroundAgentInfo[];
  /** Selected index across [main, ...agents] */
  selectedIndex: number;
  /** Whether the fleet list currently has keyboard focus */
  focused: boolean;
  /** Whether the user is currently viewing a background agent (so 'main' returns) */
  activeAgentId: string;
  /** Max agent rows before windowing */
  maxVisible?: number;
  /** Activate the option at an index, as a click on its row does. */
  onOptionPress?: (index: number) => void;
  compact?: boolean;
  /** Show the selected agent's activity or failure on its own row. */
  showDetails?: boolean;
}

const CURRENT_AGENT_DOT = '●';
const INACTIVE_AGENT_DOT = '○';

export function agentFleetDot(isCurrentAgent: boolean): string {
  return isCurrentAgent ? CURRENT_AGENT_DOT : INACTIVE_AGENT_DOT;
}

function conciseTaskText(value: string): string {
  const text = stripAnsi(value).trim().replace(/\s+/g, ' ');
  return truncateAnsiToWidth(text, TEXT_LIMITS.DESCRIPTION_MAX, '…');
}

/** Semantic fleet label, derived from explicit metadata before task content. */
export function agentFleetLabel(agent: BackgroundAgentInfo): string {
  if (agent.agentType === 'message') return 'Agent message';
  const detail = conciseTaskText(agent.description?.trim() || agent.taskPrompt);
  return detail ? `${agent.agentType} · ${detail}` : agent.agentType;
}

/** Fleet labels remain semantic, with a stable id suffix only for collisions. */
export function agentFleetLabels(agents: BackgroundAgentInfo[]): string[] {
  const baseLabels = agents.map(agentFleetLabel);
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return baseLabels.map((label, index) => {
    const agent = agents[index];
    return agent && (counts.get(label) ?? 0) > 1
      ? `${label} · ${agent.id}`
      : label;
  });
}

function statusColor(status: BackgroundAgentStatus): string | undefined {
  switch (status) {
    case 'running': return UI_COLORS.PRIMARY;
    case 'done': return UI_COLORS.SUCCESS;
    case 'error': return UI_COLORS.ERROR;
    case 'cancelled': return undefined; // dimmed
  }
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k tokens`;
  return `${tokens} tokens`;
}

const MIN_LABEL_WIDTH = 10;
/** Label space kept free before the model is given room on the row. */
const MODEL_ROW_LABEL_WIDTH = 20;

/** Row metadata that fits, dropping tokens before the model and never the outcome. */
export function agentFleetSuffix(agent: BackgroundAgentInfo, rowWidth: number, now: number): string {
  const elapsed = '  ' + formatElapsed(Math.round(((agent.endTime ?? now) - agent.startTime) / 1000));
  const status = agent.stopping ? 'stopping' : agent.status === 'cancelled' ? 'canceled' : agent.status;
  const outcome = status === 'running' ? '' : ' (' + status + ')';
  const tokens = ' · ' + formatTokens(agent.tokens);
  const model = agent.model && ' · ' + stripAnsi(agent.model);
  const withModel = model ? [elapsed + model + tokens + outcome, elapsed + model + outcome] : [];
  const full = elapsed + tokens + outcome;
  return withModel.find(suffix => visibleLength(suffix) <= rowWidth - 4 - MODEL_ROW_LABEL_WIDTH)
    ?? (visibleLength(full) <= rowWidth - MIN_LABEL_WIDTH ? full : elapsed + outcome);
}

const AgentFleetViewComponent: React.FC<AgentFleetViewProps> = ({
  agents,
  selectedIndex,
  focused,
  activeAgentId,
  maxVisible = 6,
  onOptionPress,
  compact = false,
  showDetails = true,
}) => {
  const rowWidth = Math.max(1, useContentWidth() - 2);
  // Nothing to show until at least one background agent exists.
  if (agents.length === 0) {
    return null;
  }

  if (compact && !focused) {
    const runningAgents = agents.filter(agent => agent.status === 'running');
    const running = runningAgents.length;
    const failed = agents.filter(agent => agent.status === 'error').length;
    const canceled = agents.filter(agent => agent.status === 'cancelled').length;
    const summary = [
      running && running + ' running',
      failed && failed + ' failed',
      canceled && canceled + ' canceled',
    ].filter(Boolean).join(' · ') || 'done';
    const head = `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'} · ${summary}`;
    const hint = ' · ↓ manage';
    const models = [...new Set(runningAgents.flatMap(agent => agent.model ? [stripAnsi(agent.model)] : []))].join(', ');
    const modelText = models && visibleLength(head + hint) + visibleLength(models) + 3 <= rowWidth
      ? ' · ' + models : '';
    return (
      <Box paddingLeft={1}>
        <Text dimColor wrap="truncate-end">
          {head}{modelText}{hint}
        </Text>
      </Box>
    );
  }

  const now = Date.now();

  // Windowing over the agent rows (the 'main' row is always shown on top).
  const total = agents.length;
  const showScroll = total > maxVisible;
  let startIdx = 0;
  let endIdx = total;
  if (showScroll) {
    // selectedIndex is 1-based over agents (0 === main).
    const agentSel = Math.max(0, selectedIndex - 1);
    const halfWindow = Math.floor(maxVisible / 2);
    startIdx = Math.max(0, agentSel - halfWindow);
    endIdx = Math.min(total, startIdx + maxVisible);
    if (endIdx === total) startIdx = Math.max(0, endIdx - maxVisible);
  }
  const visibleAgents = agents.slice(startIdx, endIdx);
  const labels = agentFleetLabels(agents);
  const hasMoreAbove = startIdx > 0;
  const hasMoreBelow = endIdx < total;
  const selectedAgent = agents[selectedIndex - 1];

  return (
    <Box flexDirection="column" paddingX={1} marginTop={1}>
      {/* main row (selectable index 0) */}
      <Clickable onPress={onOptionPress && (() => onOptionPress(0))}>
        <SelectionIndicator isSelected={focused && selectedIndex === 0}>
          <Text color={activeAgentId === 'main' ? UI_COLORS.TEXT_DEFAULT : undefined} bold>
            {agentFleetDot(activeAgentId === 'main')} main
          </Text>
        </SelectionIndicator>
      </Clickable>

      {hasMoreAbove && (
        <Text dimColor>  ↑ {startIdx} more…</Text>
      )}

      {visibleAgents.map((agent, idx) => {
        const actualIndex = startIdx + idx + 1; // +1 for the main row
        const isSelected = focused && actualIndex === selectedIndex;
        const isViewed = activeAgentId === agent.id;
        const dot = agentFleetDot(isViewed);
        const color = statusColor(agent.status);
        const label = labels[startIdx + idx];
        const suffix = agentFleetSuffix(agent, rowWidth, now);
        const model = agent.model && stripAnsi(agent.model);
        const detail = isSelected && showDetails ? [
          model && !suffix.includes(model) && model, // The row had no room for it
          agent.status === 'error' ? agent.error : agent.stopping ? undefined : agent.activity,
        ].filter(Boolean).join(' · ') : '';
        // Selection caret and viewed-state dot take four cells. Reserve the
        // complete metadata suffix so the semantic label alone is shortened.
        const visibleLabel = truncateAnsiToWidth(label ?? '', Math.max(1, rowWidth - 4 - visibleLength(suffix)), '…');

        return (
          <React.Fragment key={agent.id}>
            <Clickable onPress={onOptionPress && (() => onOptionPress(actualIndex))}>
              <SelectionIndicator isSelected={isSelected}>
                <Text color={color} dimColor={agent.status === 'cancelled'}>{dot} </Text>
                <Text bold={isViewed}>{visibleLabel}</Text>
                <Text dimColor>{suffix}</Text>
              </SelectionIndicator>
            </Clickable>
            {detail && (
              <Text dimColor>    {truncateAnsiToWidth(stripAnsi(detail).replace(/\s+/g, ' ').trim(), Math.max(1, rowWidth - 4), '…')}</Text>
            )}
          </React.Fragment>
        );
      })}

      {hasMoreBelow && (
        <Text dimColor>  ↓ {total - endIdx} more…</Text>
      )}

      {/* Contextual hint */}
      <KeyboardHintFooter hints={focused ? [
        { key: '↑↓', label: rowWidth < 40 ? '' : 'move' }, { key: 'enter', label: 'view' },
        ...(selectedAgent?.status === 'running' && !selectedAgent.stopping ? [{ key: 'x', label: 'stop' }] : []),
        { key: 'esc', label: 'back' },
      ] : [{ key: '↓', label: 'manage agents' }, { key: 'ctrl+b', label: 'background' }]}/>
    </Box>
  );
};

export const AgentFleetView = React.memo(AgentFleetViewComponent);
