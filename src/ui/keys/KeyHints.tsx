/** Hints for the keys that work right now, written from the keymap. */
import React from 'react';
import { Box, Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useLiveHints } from './KeyRouter.js';
import { keyNames, KEYMAP, type Action, type Binding, type Scope } from './keymap.js';

export interface Hint {
  /** Whose key it is. */
  scope: Scope;
  /** The key itself, the first if there are several. */
  chord: string;
  /** As written on screen. */
  keys: string;
  label: string;
}

const SEPARATOR = ` ${GLYPHS.separator} `;

/** The hint for an action, or for several that belong together such as Up and Down. */
export function hint<S extends Scope>(scope: S, actions: Action<S> | readonly Action<S>[], label?: string): Hint {
  const bindings: Record<string, Binding> = KEYMAP[scope];
  const chosen = (Array.isArray(actions) ? actions : [actions]).map(action => bindings[action as string]!);
  return { scope, chord: chosen[0]!.keys[0]!, keys: keyNames(chosen), label: label ?? chosen[0]!.label };
}

/** The usual hints of a list. */
export const listHints = (select: string, leave = 'cancel', scope: 'surface' | 'request' = 'surface'): Hint[] => [
  hint(scope, ['up', 'down']),
  hint(scope, 'select', select),
  scope === 'surface' ? hint(scope, 'back', leave) : hint('request', 'cancel', leave),
];

export const hintText = (hint: Hint): string => `${hint.keys} ${hint.label}`;
const widthOf = (hints: readonly Hint[]): number => visibleLength(hints.map(hintText).join(SEPARATOR));
const leaves = (hint: Hint): boolean => hint.keys === 'esc';

/** Drops hints from the right until the rest fit. Esc is last and never dropped: it is the way out. */
export function fitHints(hints: readonly Hint[], width: number): Hint[] {
  const kept = hints.filter(hint => !leaves(hint));
  const way = hints.filter(leaves);
  while (kept.length > 0 && widthOf([...kept, ...way]) > width) kept.pop();
  return [...kept, ...way];
}

export const KeyHints = React.memo(function KeyHints({ hints, width, dimmed = false, inline = false }: {
  hints: readonly Hint[];
  /** Columns available; the readable width of a surface unless given. */
  width?: number;
  /** The keys do nothing yet. */
  dimmed?: boolean;
  /** Without the blank row that sets a footer apart. */
  inline?: boolean;
}) {
  const theme = useTheme();
  const surfaceWidth = Math.max(1, useContentWidth() - 2);
  return (
    <Box marginTop={inline ? 0 : 1}>
      <Text {...(dimmed ? theme.muted : undefined)} wrap="truncate-end">
        {fitHints(hints, width ?? surfaceWidth).map((item, index) => (
          <React.Fragment key={item.keys + item.label}>
            {index > 0 && <Text {...theme.muted}>{SEPARATOR}</Text>}
            {item.keys}
            <Text {...theme.muted}> {item.label}</Text>
          </React.Fragment>
        ))}
      </Text>
    </Box>
  );
});

/** Hints on a line that stays on screen while something else can have the keys. */
export function AmbientHints({ hints, width }: { hints: readonly Hint[]; width?: number }) {
  return <KeyHints inline dimmed hints={useLiveHints(hints)} width={width}/>;
}
