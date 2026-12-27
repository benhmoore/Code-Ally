/**
 * AgentFleetView - Live list of background agents below the prompt input
 *
 * Renders a 'main' row plus one row per background agent (state, task,
 * elapsed, model, tokens). The selected agent also shows its current activity
 * or failure. The user reaches it with ↓ from the prompt, navigates with ↑/↓,
 * presses Enter to enter an agent's conversation, and Esc to go back to the
 * prompt. Until then it is one row that says how many are running, and nothing
 * once all have ended: the conversation tells how.
 *
 * Display-only: its keys are handled by useFleetNavigation.
 *
 * The selectable list is [main, ...agents]; selectedIndex 0 === 'main'.
 */

import React from 'react';
import { Box, Text } from 'ink';
import { BackgroundAgentInfo } from '../hooks/useBackgroundAgents.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { useListWindow, WindowedList } from './ListWindow.js';
import { footerHints, hint, hintText, KeyHints } from '../keys/KeyHints.js';
import { useLiveHints } from '../keys/KeyRouter.js';
import { plural, SEPARATOR, joined } from '@utils/format.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { AgentState } from './AgentState.js';
import { formatElapsed } from '@utils/time.js';
import { TEXT_LIMITS } from '@config/constants.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';

export interface AgentFleetViewProps {
  /** Background agents (excludes the implicit 'main' row) */
  agents: BackgroundAgentInfo[];
  /** Selected index across [main, ...agents] */
  selectedIndex: number;
  /** Whether the fleet list currently has keyboard focus */
  focused: boolean;
  /** Down goes to this list only from an empty prompt. */
  manageable?: boolean;
  /** Whether the user is currently viewing a background agent (so 'main' returns) */
  activeAgentId: string;
  /** Max agent rows before windowing */
  maxVisible?: number;
  /** Activate the option at an index, as a click on its row does. */
  onOptionPress?: (index: number) => void;
  /** Show the selected agent's activity or failure on its own row. */
  showDetails?: boolean;
}

const CURRENT = `${SEPARATOR}current`;
/** The mark of the selection and the state in front of a label. */
const STATE_WIDTH = 4;
const MANAGE_HINT = [hint('composer', 'down', 'manage')];

function conciseTaskText(value: string): string {
  const text = stripAnsi(value).trim().replace(/\s+/g, ' ');
  return truncateAnsiToWidth(text, TEXT_LIMITS.DESCRIPTION_MAX);
}

/** What an agent works on, which tells it from the others. */
function agentFleetLabel(agent: BackgroundAgentInfo): string {
  if (agent.agentType === 'message') return 'Agent message';
  return conciseTaskText(agent.description?.trim() || agent.taskPrompt) || 'Agent';
}

/** With the id only where two would read the same. */
export function agentFleetLabels(agents: BackgroundAgentInfo[]): string[] {
  const baseLabels = agents.map(agentFleetLabel);
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return baseLabels.map((label, index) => {
    const agent = agents[index];
    return agent && (counts.get(label) ?? 0) > 1
      ? joined(label, agent.id)
      : label;
  });
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tokens` : plural(tokens, 'token');
}

/** The space before the metadata of a row. */
const GAP = '  ';

/** Metadata that fits beside the whole label: the time always, then the model, then the tokens. */
export function agentFleetSuffix(agent: BackgroundAgentInfo, room: number, now: number): string {
  const time = GAP + joined(formatElapsed(Math.round(((agent.endTime ?? now) - agent.startTime) / 1000)), agent.stopping && 'stopping');
  const model = agent.model && stripAnsi(agent.model);
  const tokens = agent.tokens > 0 && formatTokens(agent.tokens);
  return [joined(time, model, tokens), joined(time, model)].find(suffix => visibleLength(suffix) <= room) ?? time;
}

const AgentFleetViewComponent: React.FC<AgentFleetViewProps> = ({
  agents,
  selectedIndex,
  focused,
  manageable = true,
  activeAgentId,
  maxVisible = 6,
  onOptionPress,
  showDetails = true,
}) => {
  const theme = useTheme();
  const rowWidth = Math.max(1, useContentWidth() - 2);
  const liveManage = useLiveHints(MANAGE_HINT);
  // The main row is above the list, so it can always be seen.
  const view = useListWindow({
    count: agents.length,
    room: maxVisible,
    selected: selectedIndex - 1,
  });
  if (!focused) {
    const runningAgents = agents.filter(agent => agent.status === 'running');
    if (!runningAgents.length) return null;
    const head = `${plural(runningAgents.length, 'agent')} running`;
    const hints = manageable ? liveManage.map(item => `${SEPARATOR}${hintText(item)}`).join('') : '';
    const manage = visibleLength(head + hints) <= rowWidth ? hints : '';
    const models = [...new Set(runningAgents.flatMap(agent => agent.model ? [stripAnsi(agent.model)] : []))].join(', ');
    const modelText = models && visibleLength(head + manage) + visibleLength(models) + 3 <= rowWidth
      ? SEPARATOR + models : '';
    return (
      <Box paddingLeft={1}>
        <Text {...theme.muted} wrap="truncate-end">
          {head}{modelText}{manage}
        </Text>
      </Box>
    );
  }

  if (!agents.length) return null;
  const now = Date.now();

  const labels = agentFleetLabels(agents);
  const selectedAgent = agents[selectedIndex - 1];

  return (
    <Box flexDirection="column" paddingX={1} marginTop={1}>
      {/* main row (selectable index 0) */}
      <Clickable onPress={onOptionPress && (() => onOptionPress(0))}>
        <SelectionIndicator isSelected={selectedIndex === 0}>
          {'  '}main<Text {...theme.muted}>{activeAgentId === 'main' && CURRENT}</Text>
        </SelectionIndicator>
      </Clickable>

      <WindowedList window={view}>
        {agents.slice(view.start, view.end).map((agent, idx) => {
          const actualIndex = view.start + idx + 1; // +1 for the main row
          const isSelected = actualIndex === selectedIndex;
          const isViewed = activeAgentId === agent.id;
          const label = labels[view.start + idx] ?? '';
          const current = isViewed ? CURRENT : '';
          const suffix = current + agentFleetSuffix(agent, rowWidth - STATE_WIDTH - visibleLength(label + current), now);
          const model = agent.model && stripAnsi(agent.model);
          const detail = isSelected && showDetails ? joined(
            model && !suffix.includes(model) && model, // The row had no room for it
            agent.status === 'error' ? agent.error : agent.stopping ? undefined : agent.activity
          ) : '';
          const visibleLabel = truncateAnsiToWidth(label, Math.max(1, rowWidth - STATE_WIDTH - visibleLength(suffix)));

          return (
            <React.Fragment key={agent.id}>
              <Clickable onPress={onOptionPress && (() => onOptionPress(actualIndex))}>
                <SelectionIndicator isSelected={isSelected}>
                  <AgentState status={agent.status} stopping={agent.stopping} offset={actualIndex - 1}/> {visibleLabel}
                  <Text {...theme.muted}>{suffix}</Text>
                </SelectionIndicator>
              </Clickable>
              {detail && (
                <Text {...theme.muted}>{' '.repeat(STATE_WIDTH)}{truncateAnsiToWidth(stripAnsi(detail).replace(/\s+/g, ' ').trim(), Math.max(1, rowWidth - STATE_WIDTH))}</Text>
              )}
            </React.Fragment>
          );
        })}
      </WindowedList>

      {/* Contextual hint */}
      <KeyHints width={rowWidth} hints={footerHints('fleet', {
        move: true,
        enter: 'view',
        keys: selectedAgent?.status === 'running' && !selectedAgent.stopping ? [hint('fleet', 'stop')] : [],
      })}/>
    </Box>
  );
};

export const AgentFleetView = React.memo(AgentFleetViewComponent);
