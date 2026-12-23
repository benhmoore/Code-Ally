/** One line that says what happened to what. */
import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import type { ToolCallState } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { getToolCallTiming } from '@utils/toolTiming.js';
import { Clickable } from '../components/Clickable.js';
import { countDiffLines } from '../components/DiffDisplay.js';
import { ProgressIndicator } from '../components/ProgressIndicator.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { linkFileNameIn } from '../utils/fileLinks.js';
import { formatDuration } from '../utils/timeUtils.js';
import { callFile, callName, callTarget } from './call.js';
import { outcomeOf } from './outcome.js';

/** Time is worth a place on the row once somebody could wonder. */
export const SHOW_TIME_AFTER_MS = 2000;

const SEPARATOR = ` ${GLYPHS.separator} `;
/** The target keeps this much before anything behind it is dropped. */
const MIN_TARGET = 12;
/** It keeps this much where that is enough to show it whole. */
const MIN_WHOLE_TARGET = 24;
/** Fewer cells than this say nothing. */
const MIN_USEFUL_TARGET = 4;

export interface RowContent {
  word?: string;
  name: string;
  target?: string;
  /** Behind the target, the most important first: the last ones are dropped where there is no room. */
  trailing?: readonly Trailing[];
}

export interface Trailing {
  text: string;
  /** A role for each word, where they mean something on their own. */
  roles?: readonly Role[];
}

export interface RowLayout {
  name: string;
  target: string;
  trailing: Trailing[];
  /** The word and the name do not fit beside each other, so the name begins a second row. */
  split: boolean;
}

/** Fit a row into the cells behind its glyph. The word and the name stay whole and the target gives way. */
export function layoutRow({ word, name, target = '', trailing = [] }: RowContent, width: number): RowLayout {
  const split = !!word && visibleLength(word + SEPARATOR + name) > width;
  const shownName = truncateAnsiToWidth(name, width);
  const left = width - visibleLength(shownName) - (word && !split ? visibleLength(word + SEPARATOR) : 0);
  const whole = target ? SEPARATOR.length + visibleLength(target) : 0;
  const kept: Trailing[] = [];
  let used = 0;
  for (const item of trailing) {
    const cells = visibleLength(SEPARATOR + item.text);
    const least = SEPARATOR.length + (whole + used <= left ? MIN_WHOLE_TARGET : MIN_TARGET);
    if (Math.min(whole, least) + used + cells > left) break;
    kept.push(item);
    used += cells;
  }
  const room = left - used - SEPARATOR.length;
  return {
    name: shownName, trailing: kept, split,
    target: room >= Math.min(MIN_USEFUL_TARGET, visibleLength(target)) ? truncateAnsiToWidth(target, room) : '',
  };
}

/** Milliseconds a call has run, current to the second while it runs. */
export function useExecutionTime(call: ToolCallState): number {
  const running = call.status === 'executing';
  const [now, setNow] = useState(() => Date.now());
  const start = call.executionStartTime;
  useEffect(() => {
    if (!running || start === undefined) return undefined;
    return AnimationTicker.getInstance().subscribe(() => setNow(previous => {
      const current = Date.now();
      return Math.floor((current - start) / 1000) === Math.floor((previous - start) / 1000) ? previous : current;
    }));
  }, [running, start]);
  return getToolCallTiming(call, now).executionMs;
}

function trailingOf(call: ToolCallState, executionMs: number, open: boolean): Trailing[] {
  const items: Trailing[] = [];
  if (isAgentDelegationTool(call.toolName)) {
    if (call.agentModel) items.push({ text: stripAnsi(call.agentModel) });
    if (call.isCompacting) items.push({ text: 'compacting' });
    if (open && call.arguments?.thoroughness) items.push({ text: String(call.arguments.thoroughness) });
  }
  if (call.toolName === 'bash' && call.arguments?.run_in_background === true) items.push({ text: 'background' });
  if (typeof call.result?.total_lines === 'number') items.push({ text: plural(call.result.total_lines, 'line') });
  if (call.diffPreview) {
    const changed = countDiffLines(call.diffPreview);
    if (!changed) items.push({ text: 'too large to preview' });
    else if (changed.added || changed.removed) {
      items.push({ text: `${GLYPHS.added}${changed.added} ${GLYPHS.removed}${changed.removed}`, roles: ['success', 'danger'] });
    }
  }
  // An agent call returns as soon as the agent has started, which says nothing about its task.
  if (call.toolName !== 'agent' && executionMs >= SHOW_TIME_AFTER_MS) items.push({ text: formatDuration(executionMs) });
  return items;
}

export const Row = React.memo(function Row({ call, width, nested = false, open = false, hyperlinks = false, onToggle }: {
  call: ToolCallState;
  width: number;
  /** Below the row of another call. */
  nested?: boolean;
  open?: boolean;
  hyperlinks?: boolean;
  onToggle?: (id: string) => void;
}) {
  const theme = useTheme();
  const { glyph, word, role } = outcomeOf(call);
  const executionMs = useExecutionTime(call);
  const label = callTarget(call);
  // A notice has no name of its own: what it says stands in its place.
  const notice = call.hideToolName && label;
  const { name, target, trailing, split } = layoutRow({
    word, name: notice || callName(call), target: notice ? '' : label, trailing: trailingOf(call, executionMs, open),
  }, Math.max(1, width - 2));
  const file = hyperlinks ? callFile(call) : undefined;
  const style = role && theme[role];
  const icon = call.status === 'executing' ? <ProgressIndicator/> : <Text {...style}>{glyph}</Text>;
  return (
    <Clickable flexDirection="column" flexShrink={0} width={width} onPress={onToggle && (() => onToggle(call.id))}>
      {split && <Text>{icon} <Text {...style}>{word}</Text></Text>}
      <Text wrap="truncate-end">
        {split ? '  ' : <>{icon} </>}
        {word && !split && <Text {...style}>{word}{SEPARATOR}</Text>}
        <Text {...style} bold={!nested && !notice}>{name}</Text>
        {target && <Text {...theme.muted}>{SEPARATOR}{file ? linkFileNameIn(target, file) : target}</Text>}
        {trailing.map(({ text, roles }) => <React.Fragment key={text}>
          <Text {...theme.muted}>{SEPARATOR}</Text>
          {text.split(' ').map((part, index) => (
            <Text key={index} {...theme[roles?.[index] ?? 'muted']}>{index > 0 && ' '}{part}</Text>
          ))}
        </React.Fragment>)}
      </Text>
    </Clickable>
  );
});
