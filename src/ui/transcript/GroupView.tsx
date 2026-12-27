/** A run of routine calls in one row. Opening it lists the calls. */
import React from 'react';
import { Box, Text } from 'ink';
import type { Config, ToolCallTreeNode } from '@shared/index.js';
import { plural, SEPARATOR } from '@utils/format.js';
import { SessionMark } from './SessionMark.js';
import { isFinishedToolStatus, shownStatus } from '@utils/toolStatus.js';
import { formatDuration } from '@utils/time.js';
import { visibleLength } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { ProgressIndicator, toolMotion } from '../components/ProgressIndicator.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { CallView } from './Details.js';
import { fitTargets, type CallGroup } from './groups.js';
import { callName } from './call.js';
import { SHOW_TIME_AFTER_MS, useExecutionTime } from './Row.js';

function ActiveLabel({ call, label }: { call: ToolCallTreeNode; label: string }) {
  const theme = useTheme();
  const elapsed = useExecutionTime(call);
  return (
    <Text {...theme.accent}>
      {shownStatus(call).status === 'executing' ? <ProgressIndicator kind={toolMotion(call.toolName)}/>
        : call.status === 'awaiting_user' ? GLYPHS.needsYou : GLYPHS.waiting} {label}
      {elapsed >= SHOW_TIME_AFTER_MS && <Text {...theme.muted}>{SEPARATOR}{formatDuration(elapsed)}</Text>}
    </Text>
  );
}

export function GroupView({ group, open, width, config, onToggle, onToggleCall }: {
  group: CallGroup;
  open: boolean;
  width: number;
  config?: Partial<Config>;
  onToggle?: () => void;
  onToggleCall?: (id: string) => void;
}) {
  const theme = useTheme();
  const { text, failures, targets, calls } = group;
  const active = calls.filter(call => !isFinishedToolStatus(shownStatus(call).status));
  const current = active.find(call => shownStatus(call).status === 'executing') ?? active[0];
  const [before, after] = failures ? text.split(failures) : [text];
  const label = current ? active.length === 1 ? callName(current) : plural(active.length, 'tool') : '';
  // Leave room for the running time so a tick doesn't displace a target.
  const reserve = current ? visibleLength(label + SEPARATOR + '1m 00s' + SEPARATOR) : 0;
  const named = fitTargets(targets, Math.min(42, width - reserve - visibleLength(`${GLYPHS.done} ${text}${SEPARATOR}`)));
  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Clickable flexShrink={0} width={width} onPress={onToggle}>
        <Text wrap="truncate-end">
          {current ? open ? `${GLYPHS.waiting} ${label}` : <ActiveLabel key={current.id} call={current} label={label}/> : GLYPHS.done}
          <Text {...theme.muted}>{current ? text && SEPARATOR : ' '}{before}</Text>
          {failures && <><Text {...theme.danger}>{failures}</Text><Text {...theme.muted}>{after}</Text></>}
          {named && <Text {...theme.muted}>{SEPARATOR}{named}</Text>}
        </Text>
      </Clickable>
      {open && (
        <Box flexDirection="column" paddingLeft={2}>
          {group.items.map(item => item.type === 'mark'
            ? <SessionMark key={'mark-' + item.mark.id} mark={item.mark} width={Math.max(1, width - 2)} expanded/>
            : <CallView key={item.call.id} call={item.call} width={Math.max(1, width - 2)} config={config} nested preview onToggle={onToggleCall}/>)}
        </Box>
      )}
    </Box>
  );
}
