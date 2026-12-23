/** Pick a saved conversation with a bounded, readable preview per row. */
import React from 'react';
import { Box, Text } from 'ink';
import type { SessionInfo } from '@shared/index.js';
import { formatRelativeTime } from '../utils/timeUtils.js';
import { selectorText } from '../utils/formatters.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { Clickable } from './Clickable.js';
import { hint, KeyHints, listHints } from '../keys/KeyHints.js';
import { homePath, plural, truncateMiddle } from '../theme/format.js';
import { visibleLength } from '@utils/terminalText.js';
import { SelectorLoadStatus, type SelectorLoadState } from './SelectorLoadStatus.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { centeredWindow, visibleItemBudget } from '../utils/layout.js';

export interface SessionSelectorProps {
  loadState?: SelectorLoadState;
  onRetry?: () => void;
  sessions: SessionInfo[];
  selectedIndex: number;
  visible?: boolean;
  maxVisible?: number;
  onOptionPress?: (index: number) => void;
}

export function SessionSelector({
  sessions,
  selectedIndex,
  loadState,
  onRetry,
  visible = true,
  maxVisible = 10,
  onOptionPress,
}: SessionSelectorProps) {
  const rows = useTerminalRows();
  const width = Math.max(1, useContentWidth() - 4);
  if (!visible) return null;
  if (loadState) return <SelectorLoadStatus title="Resume session" state={loadState} onRetry={onRetry} />;
  if (!sessions.length)
    return (
      <InteractiveSurface
        title="Resume session"
        footer={<KeyHints hints={[hint('surface', 'back', 'close')]}/>}
      >
        <Text>No saved sessions in this project</Text>
        <Text dimColor>A conversation is saved as soon as you send a message</Text>
      </InteractiveSurface>
    );
  const window = centeredWindow(
    sessions,
    selectedIndex,
    visibleItemBudget(rows, { chromeRows: 9, rowsPerItem: 3, maximum: maxVisible })
  );
  const selected = Math.max(0, Math.min(sessions.length - 1, selectedIndex));
  return (
    <InteractiveSurface
      title="Resume session"
      meta={`${selected + 1} of ${sessions.length}`}
      footer={<KeyHints hints={listHints('resume')}/>}
    >
      {window.above > 0 && <Text dimColor>↑ {window.above} more</Text>}
      {window.items.map((session, index) => {
        const actualIndex = window.start + index;
        const facts = `${plural(session.message_count, 'message')} · ${formatRelativeTime(session.last_modified_timestamp)} · `;
        return (
          <Clickable
            key={session.session_id}
            flexDirection="column"
            onPress={onOptionPress && (() => onOptionPress(actualIndex))}
          >
            <SelectionIndicator isSelected={actualIndex === selected}>
              {selectorText(session.display_name || 'Untitled session', width)}
            </SelectionIndicator>
            <Box paddingLeft={2} flexDirection="column">
              <Text wrap="truncate-end">{selectorText(session.lastUserMessage || 'No message preview', width)}</Text>
              <Text dimColor wrap="truncate-end">
                {facts}{truncateMiddle(homePath(session.working_dir), width - visibleLength(facts))}
              </Text>
            </Box>
          </Clickable>
        );
      })}
      {window.below > 0 && <Text dimColor>↓ {window.below} more</Text>}
    </InteractiveSurface>
  );
}
