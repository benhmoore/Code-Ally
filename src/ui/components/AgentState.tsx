/** How an agent is doing: the glyph in front of its name, and the word where there is room for one. */
import React from 'react';
import { Text } from 'ink';
import type { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { ProgressIndicator } from './ProgressIndicator.js';

const STATES = {
  done: { word: 'Completed', glyph: GLYPHS.done, role: 'success' },
  error: { word: 'Failed', glyph: GLYPHS.failed, role: 'danger' },
  cancelled: { word: 'Canceled', glyph: GLYPHS.canceled, role: 'muted' },
} as const satisfies Record<Exclude<BackgroundAgentStatus, 'running'>, unknown>;

export const agentStateWord = (status: BackgroundAgentStatus, stopping = false): string =>
  status !== 'running' ? STATES[status].word : stopping ? 'Stopping' : 'Running';

export function AgentState({ status, stopping, offset }: { status: BackgroundAgentStatus; stopping?: boolean; offset?: number }) {
  const theme = useTheme();
  if (status === 'running') return <ProgressIndicator kind={stopping ? 'stop' : 'active'} offset={offset}/>;
  const { glyph, role } = STATES[status];
  return <Text {...theme[role]}>{glyph}</Text>;
}
