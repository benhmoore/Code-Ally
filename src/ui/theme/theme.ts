/**
 * What colours and text attributes mean. Components name a role; only this file
 * names a colour.
 *
 * Text itself has no role: it keeps the terminal's own colour, which is the one
 * the user can read.
 */
import type { TerminalBackground } from '@utils/terminalInput.js';
import type { Style } from '@utils/terminalStyle.js';

export type Role =
  /** Secondary text. */
  | 'muted'
  /** Ally's own colour: work in progress, and names and code in text. */
  | 'accent'
  /** Selected row, focused field. */
  | 'focus'
  | 'success'
  /** Needs attention, still recoverable. */
  | 'warning'
  /** Failed, destructive, or without safeguards. */
  | 'danger'
  /** Links and notices. */
  | 'info'
  /** Behind messages the user sent. */
  | 'userFill'
  /** Behind added and removed lines. */
  | 'addedFill'
  | 'removedFill'
  /** The text cursor. */
  | 'cursor';

export type Theme = Readonly<Record<Role, Style>>;

const FILLS = {
  dark: { user: '#3a3d44', added: '#143214', removed: '#321414' },
  light: { user: '#e4e6eb', added: '#d7f5dd', removed: '#ffe0e0' },
} as const;

export interface ThemeOptions {
  /** False when nothing may be coloured. */
  color?: boolean;
  /** Unknown when the terminal has not said. No fills then: they could hide the text on them. */
  background?: TerminalBackground;
}

const WITHOUT_COLOR: Theme = {
  muted: { dimColor: true },
  accent: { bold: true },
  focus: { bold: true },
  success: {},
  warning: { bold: true },
  // Bold is for the selected row. The words say what is destructive, and a glyph what failed.
  danger: {},
  info: {},
  userFill: {},
  addedFill: {},
  removedFill: {},
  cursor: { inverse: true },
};

export function createTheme({ color = true, background }: ThemeOptions = {}): Theme {
  if (!color) return WITHOUT_COLOR;
  const accent = background === 'light' ? '#8a6100' : 'yellow';
  const fills = background && FILLS[background];
  return {
    muted: { dimColor: true },
    accent: { color: accent },
    focus: { color: accent, bold: true },
    success: { color: 'green' },
    // Not the terminal's yellow, which is the accent.
    warning: { color: background === 'light' ? '#b35c00' : '#ea800d' },
    danger: { color: 'red' },
    info: { color: background === 'light' ? 'blue' : 'cyan' },
    userFill: { backgroundColor: fills?.user },
    addedFill: { backgroundColor: fills?.added },
    removedFill: { backgroundColor: fills?.removed },
    cursor: { inverse: true },
  };
}
