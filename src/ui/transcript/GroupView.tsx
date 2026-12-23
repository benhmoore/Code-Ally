/** A run of routine calls in one row. Opening it lists the calls. */
import React from 'react';
import { Box, Text } from 'ink';
import type { Config } from '@shared/index.js';
import { visibleLength } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { CallView } from './Details.js';
import { fitTargets, type CallGroup } from './groups.js';

const SEPARATOR = ` ${GLYPHS.separator} `;

export function GroupView({ group, open, width, config, onToggle, onToggleCall }: {
  group: CallGroup;
  open: boolean;
  width: number;
  config?: Partial<Config>;
  onToggle?: () => void;
  onToggleCall?: (id: string) => void;
}) {
  const theme = useTheme();
  const { text, failures, targets, calls, sentence } = group;
  const [before, after] = failures ? text.split(failures) : [text];
  const room = width - visibleLength(`${GLYPHS.done} ${text}`);
  const named = fitTargets(targets, room - SEPARATOR.length);
  const end = named ? SEPARATOR + named : sentence && room > 0 ? '.' : '';
  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Clickable flexShrink={0} width={width} onPress={onToggle}>
        <Text wrap="truncate-end">
          {GLYPHS.done} <Text {...theme.muted}>{before}</Text>
          {failures && <><Text {...theme.danger}>{failures}</Text><Text {...theme.muted}>{after}</Text></>}
          {end && <Text {...theme.muted}>{end}</Text>}
        </Text>
      </Clickable>
      {open && (
        <Box flexDirection="column" paddingLeft={2}>
          {calls.map(call => <CallView key={call.id} call={call} width={Math.max(1, width - 2)} config={config} nested onToggle={onToggleCall}/>)}
        </Box>
      )}
    </Box>
  );
}
