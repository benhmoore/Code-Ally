/**
 * What colours and text attributes mean. Components name a role; only this file
 * names a colour.
 *
 * Text itself has no role: it keeps the terminal's own colour, which is the one
 * the user can read.
 */
import { DEFAULT_PROFILE_COLOR } from '@config/profileColors.js';
import type { TerminalBackground } from '@utils/terminalInput.js';
import type { Style } from '@utils/terminalStyle.js';

export type Role =
  /** Secondary text. */
  | 'muted'
  /** The profile's colour: work in progress and names that belong to the user. */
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

/** Profile colours are pastels made for a dark background; these are their readable counterparts. */
const ACCENT_ON_LIGHT: Readonly<Record<string, string>> = {
  yellow: '#8a6100',
  '#6ca8ff': '#1b5fd0',
  '#bd93f9': '#7338d1',
  '#f1fa8c': '#6b6b00',
  '#ff79c6': '#bf2079',
};

const FILLS = {
  dark: { user: '#3a3d44', added: '#143214', removed: '#321414' },
  light: { user: '#e4e6eb', added: '#d7f5dd', removed: '#ffe0e0' },
} as const;

export interface ThemeOptions {
  /** Profile colour. */
  accent?: string;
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

export function createTheme({ accent = DEFAULT_PROFILE_COLOR, color = true, background }: ThemeOptions = {}): Theme {
  if (!color) return WITHOUT_COLOR;
  const own = background === 'light' ? ACCENT_ON_LIGHT[accent] ?? accent : accent;
  const fills = background && FILLS[background];
  return {
    muted: { dimColor: true },
    accent: { color: own },
    focus: { color: own, bold: true },
    success: { color: 'green' },
    // Not the terminal's yellow, which is the default accent.
    warning: { color: background === 'light' ? '#b35c00' : '#ea800d' },
    danger: { color: 'red' },
    info: { color: background === 'light' ? 'blue' : 'cyan' },
    userFill: { backgroundColor: fills?.user },
    addedFill: { backgroundColor: fills?.added },
    removedFill: { backgroundColor: fills?.removed },
    cursor: { inverse: true },
  };
}
