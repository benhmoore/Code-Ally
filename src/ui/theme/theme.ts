/**
 * What colours and text attributes mean. Components name a role; only this file
 * names a colour.
 *
 * Text itself has no role: it keeps the terminal's own colour, which is the one
 * the user can read.
 */
import chalk from 'chalk';
import type { TerminalBackground } from '@utils/terminalInput.js';

export interface Style {
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dimColor?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  inverse?: boolean;
}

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

/** Colours a profile can have. None of them says that something succeeded, failed or informs. */
export const PROFILE_COLORS = ['yellow', '#6ca8ff', '#bd93f9', 'magenta', '#f1fa8c', '#ff79c6'] as const;
export const DEFAULT_PROFILE_COLOR = PROFILE_COLORS[0];

/** Profiles saved with a colour that now has a meaning of its own. */
const NEAREST_PROFILE_COLOR: Readonly<Record<string, string>> = {
  cyan: '#6ca8ff',
  '#8be9fd': '#6ca8ff',
  '#50fa7b': '#f1fa8c',
};

export function profileColor(stored: unknown): string {
  if (typeof stored !== 'string') return DEFAULT_PROFILE_COLOR;
  const color = NEAREST_PROFILE_COLOR[stored] ?? stored;
  return PROFILE_COLORS.find(known => known === color) ?? DEFAULT_PROFILE_COLOR;
}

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
  danger: { bold: true },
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

const NAMED_COLORS = chalk as unknown as Record<string, ((text: string) => string) | undefined>;

/** Style a string that is measured or wrapped before Ink draws it. */
export function paint(text: string, style: Style): string {
  let painted = text;
  if (style.color) {
    painted = style.color.startsWith('#') ? chalk.hex(style.color)(painted) : NAMED_COLORS[style.color]?.(painted) ?? painted;
  }
  if (style.bold) painted = chalk.bold(painted);
  if (style.dimColor) painted = chalk.dim(painted);
  if (style.italic) painted = chalk.italic(painted);
  if (style.underline) painted = chalk.underline(painted);
  if (style.strikethrough) painted = chalk.strikethrough(painted);
  if (style.inverse) painted = chalk.inverse(painted);
  return painted;
}
