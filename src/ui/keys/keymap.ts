/**
 * Every key the terminal UI responds to, by the scope that owns it.
 *
 * A key goes to exactly one owner: the first scope in SCOPES that is active and
 * handles it. The same key therefore means whatever is in front of the user.
 */
import type { Key } from 'ink';

export const SCOPES = [
  'request',
  'surface',
  'search',
  'fleet',
  'completion',
  'browsing',
  'composer',
  'transcript',
  'app',
] as const;
export type Scope = (typeof SCOPES)[number];

/** Scopes that cover the composer. What they leave unhandled reaches only the scopes behind it. */
export const MODAL_SCOPES: ReadonlySet<Scope> = new Set(['request', 'surface']);
export const SCOPES_BEHIND_MODALS: ReadonlySet<Scope> = new Set(['transcript', 'app']);

export interface Binding {
  /** Chords as written by `chord()`, the one to show first. */
  keys: readonly string[];
  /** Lower-case verb for hints. */
  label: string;
}

const LIST = {
  up: { keys: ['up'], label: 'move' },
  down: { keys: ['down'], label: 'move' },
  pageUp: { keys: ['pageup'], label: 'page' },
  pageDown: { keys: ['pagedown'], label: 'page' },
  first: { keys: ['home', 'ctrl+a'], label: 'first' },
  last: { keys: ['end', 'ctrl+e'], label: 'last' },
  select: { keys: ['enter'], label: 'select' },
  next: { keys: ['tab'], label: 'next' },
  previous: { keys: ['shift+tab'], label: 'previous' },
} as const;

export const KEYMAP = {
  request: {
    ...LIST,
    toggle: { keys: ['space'], label: 'toggle' },
    left: { keys: ['left'], label: 'previous field' },
    right: { keys: ['right'], label: 'next field' },
    cancel: { keys: ['esc'], label: 'cancel' },
  },
  surface: {
    ...LIST,
    create: { keys: ['n'], label: 'new' },
    retry: { keys: ['r'], label: 'retry' },
    back: { keys: ['esc'], label: 'back' },
  },
  search: {
    next: { keys: ['enter', 'up'], label: 'next' },
    previous: { keys: ['shift+enter', 'down'], label: 'previous' },
    restart: { keys: ['ctrl+f'], label: 'find' },
    erase: { keys: ['backspace'], label: 'erase' },
    close: { keys: ['esc', 'ctrl+c'], label: 'close' },
  },
  fleet: {
    up: { keys: ['up'], label: 'move' },
    down: { keys: ['down'], label: 'move' },
    open: { keys: ['enter'], label: 'open' },
    stop: { keys: ['x'], label: 'stop' },
    background: { keys: ['ctrl+b'], label: 'background' },
    leave: { keys: ['esc'], label: 'back' },
  },
  completion: {
    up: { keys: ['up'], label: 'move' },
    down: { keys: ['down'], label: 'move' },
    pageUp: { keys: ['pageup'], label: 'page' },
    pageDown: { keys: ['pagedown'], label: 'page' },
    accept: { keys: ['enter'], label: 'accept' },
    complete: { keys: ['tab'], label: 'complete' },
    dismiss: { keys: ['esc'], label: 'dismiss' },
  },
  /** The transcript is scrolled back. */
  browsing: {
    latest: { keys: ['esc'], label: 'latest' },
  },
  composer: {
    send: { keys: ['enter'], label: 'send' },
    backgroundAndSend: { keys: ['ctrl+enter'], label: 'background and send' },
    queue: { keys: ['alt+enter'], label: 'queue' },
    recall: { keys: ['alt+up'], label: 'recall queued' },
    up: { keys: ['up'], label: 'history' },
    down: { keys: ['down'], label: 'history' },
    complete: { keys: ['tab'], label: 'complete' },
    mode: { keys: ['shift+tab'], label: 'permission mode' },
    background: { keys: ['ctrl+b'], label: 'background' },
    find: { keys: ['ctrl+f'], label: 'find' },
    interrupt: { keys: ['esc'], label: 'interrupt' },
  },
  transcript: {
    pageUp: { keys: ['pageup'], label: 'history' },
    pageDown: { keys: ['pagedown'], label: 'history' },
  },
  app: {
    interrupt: { keys: ['ctrl+c'], label: 'interrupt' },
    details: { keys: ['ctrl+o'], label: 'details' },
  },
} as const satisfies Record<Scope, Record<string, Binding>>;
export type Action<S extends Scope> = keyof (typeof KEYMAP)[S];

export interface KeyPress {
  input: string;
  key: Key;
  /** Pasted text. It never matches a binding. */
  pasted?: boolean;
}

const NAMED = [
  ['upArrow', 'up'],
  ['downArrow', 'down'],
  ['leftArrow', 'left'],
  ['rightArrow', 'right'],
  ['pageUp', 'pageup'],
  ['pageDown', 'pagedown'],
  ['home', 'home'],
  ['end', 'end'],
  ['return', 'enter'],
  ['escape', 'esc'],
  ['tab', 'tab'],
  // Terminals disagree about which of the two the erase key sends.
  ['backspace', 'backspace'],
  ['delete', 'backspace'],
] as const;

/** The name of a key press, such as `ctrl+enter` or `n`. Text that is not one key has none. */
export function chord({ input, key, pasted }: KeyPress): string | undefined {
  if (pasted) return undefined;
  // Ink drops the escape prefix of Alt+Enter without reporting either key.
  if (input === '\r' && !key.return) return 'alt+enter';
  const named = NAMED.find(([property]) => key[property])?.[1];
  const name = named ?? (input === ' ' ? 'space' : input.toLowerCase());
  if (!name || (!named && name !== 'space' && Array.from(name).length > 1)) return undefined;
  return [
    key.ctrl && 'ctrl+',
    key.meta && 'alt+',
    key.super && 'super+',
    // Shift is already part of a printed character.
    key.shift && (named || key.ctrl) && 'shift+',
    name,
  ].filter(Boolean).join('');
}

/** The action a press stands for in a scope, if any. */
export function resolveAction<S extends Scope>(scope: S, press: KeyPress): Action<S> | undefined {
  const name = chord(press);
  if (!name) return undefined;
  return Object.entries<Binding>(KEYMAP[scope])
    .find(([, binding]) => binding.keys.includes(name))?.[0] as Action<S> | undefined;
}

/** Whether a scope gives a chord a meaning. */
export const binds = (scope: Scope, name: string): boolean =>
  Object.values<Binding>(KEYMAP[scope]).some(binding => binding.keys.includes(name));
