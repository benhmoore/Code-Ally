/** Hints for the keys that work right now, written from the keymap. */
import React from 'react';
import { Text } from 'ink';
import { visibleLength } from '@utils/terminalText.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useLiveHints } from './KeyRouter.js';
import { keyNames, KEYMAP, type Action, type Binding, type Scope } from './keymap.js';
import { SEPARATOR } from '@utils/format.js';

export interface Hint {
  /** Whose key it is. */
  scope: Scope;
  /** The key itself, the first if there are several. */
  chord: string;
  /** As written on screen. */
  keys: string;
  label: string;
  /** Nobody would guess it, and nothing can be done without it. */
  essential?: boolean;
}

/** The hint for an action, or for several that belong together such as Up and Down. */
export function hint<S extends Scope>(scope: S, actions: Action<S> | readonly Action<S>[], label?: string): Hint {
  const bindings: Record<string, Binding> = KEYMAP[scope];
  const chosen = (Array.isArray(actions) ? actions : [actions]).map(action => bindings[action as string]!);
  return { scope, chord: chosen[0]!.keys[0]!, keys: keyNames(chosen), label: label ?? chosen[0]!.label };
}

/** The keys every footer has, wherever something other than the composer has them. */
const FOOTERS = {
  request: { move: hint('request', ['up', 'down']), enter: hint('request', 'select'), leave: hint('request', 'cancel') },
  surface: { move: hint('surface', ['up', 'down']), enter: hint('surface', 'select'), leave: hint('surface', 'back') },
  completion: { move: hint('completion', ['up', 'down']), enter: hint('completion', 'accept'), leave: hint('completion', 'dismiss') },
  fleet: { move: hint('fleet', ['up', 'down']), enter: hint('fleet', 'open'), leave: hint('fleet', 'leave') },
} satisfies { [S in Scope]?: Record<'move' | 'enter' | 'leave', Hint> };

/** Every footer has one order: moving, Enter with the verb of what is selected, other keys, Esc. */
export function footerHints(scope: keyof typeof FOOTERS, { move, enter, keys = [], leave }: {
  /** There is more than one row to move between. */
  move?: boolean;
  /** What Enter does now, if anything. */
  enter?: string;
  keys?: readonly Hint[];
  /** What Esc does, if not what it is called in the keymap. */
  leave?: string;
}): Hint[] {
  const footer = FOOTERS[scope];
  return [
    ...(move ? [footer.move] : []),
    ...(enter ? [{ ...footer.enter, label: enter, essential: true }] : []),
    ...keys,
    leave ? { ...footer.leave, label: leave } : footer.leave,
  ];
}

export const hintText = (hint: Hint): string => hint.label ? `${hint.keys} ${hint.label}` : hint.keys;
const widthOf = (hints: readonly Hint[]): number => visibleLength(hints.map(hintText).join(SEPARATOR));
const leaves = (hint: Hint): boolean => hint.keys === 'esc';

/** Drops hints from the right until the rest fit, the essential ones last. Esc is never dropped: it is the way out. */
export function fitHints(hints: readonly Hint[], width: number): Hint[] {
  const kept = hints.filter(hint => !leaves(hint));
  const way = hints.filter(leaves);
  while (kept.length > 0 && widthOf([...kept, ...way]) > width) {
    const spare = kept.findLastIndex(hint => !hint.essential);
    kept.splice(spare, 1);
  }
  return [...kept, ...way];
}

export const KeyHints = React.memo(function KeyHints({ hints, width, dimmed = false }: {
  hints: readonly Hint[];
  /** Columns available; the readable width of a surface unless given. */
  width?: number;
  /** The keys do nothing yet. */
  dimmed?: boolean;
}) {
  const theme = useTheme();
  const surfaceWidth = Math.max(1, useContentWidth() - 2);
  return (
    <Text {...(dimmed ? theme.muted : undefined)} wrap="truncate-end">
      {fitHints(hints, width ?? surfaceWidth).map((item, index) => (
        <React.Fragment key={item.keys + item.label}>
          {index > 0 && <Text {...theme.muted}>{SEPARATOR}</Text>}
          {item.keys}
          {item.label && <Text {...theme.muted}> {item.label}</Text>}
        </React.Fragment>
      ))}
    </Text>
  );
});

/** Hints on a line that stays on screen while something else can have the keys. */
export function AmbientHints({ hints, width }: { hints: readonly Hint[]; width?: number }) {
  return <KeyHints dimmed hints={useLiveHints(hints)} width={width}/>;
}
