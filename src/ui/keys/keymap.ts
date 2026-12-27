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
  'queued',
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
  /** What it does, for /help and the README. Neighbours that share it are one entry there. */
  help?: string;
}

/** The keys of a text field, in whichever scope it is shown. */
export const EDITING = {
  newline: { keys: ['shift+enter', 'ctrl+j'], label: 'new line' },
  left: { keys: ['left', 'shift+left'], label: 'move' },
  right: { keys: ['right', 'shift+right'], label: 'move' },
  lineStart: { keys: ['home', 'ctrl+a'], label: 'line start', help: 'Go to the start or end of the line.' },
  lineEnd: { keys: ['end', 'ctrl+e'], label: 'line end', help: 'Go to the start or end of the line.' },
  wordLeft: { keys: ['alt+left', 'ctrl+left', 'alt+b'], label: 'word', help: 'Go back or forward one word.' },
  wordRight: { keys: ['alt+right', 'ctrl+right', 'alt+f'], label: 'word', help: 'Go back or forward one word.' },
  erase: { keys: ['backspace', 'shift+backspace'], label: 'erase' },
  delete: { keys: ['delete', 'shift+delete'], label: 'delete', help: 'Delete the character after the cursor.' },
  cutWord: { keys: ['ctrl+w', 'alt+backspace', 'ctrl+backspace'], label: 'cut word', help: 'Cut the word before the cursor.' },
  cutNextWord: { keys: ['alt+d', 'alt+delete', 'ctrl+delete'], label: 'cut next word', help: 'Cut the word after the cursor.' },
  cutToStart: { keys: ['ctrl+u'], label: 'cut to line start', help: 'Cut to the start or end of the line.' },
  cutToEnd: { keys: ['ctrl+k'], label: 'cut to line end', help: 'Cut to the start or end of the line.' },
  yank: { keys: ['ctrl+y'], label: 'paste cut text', help: 'Put back what was cut last.' },
  undo: { keys: ['ctrl+z'], label: 'undo', help: 'Undo or redo, also after the text was cleared.' },
  redo: { keys: ['alt+z', 'ctrl+shift+z'], label: 'redo', help: 'Undo or redo, also after the text was cleared.' },
} as const satisfies Record<string, Binding>;
export type EditingAction = keyof typeof EDITING;

const LIST = {
  up: { keys: ['up'], label: 'move', help: 'Move in a list, or scroll text that has none.' },
  down: { keys: ['down'], label: 'move', help: 'Move in a list, or scroll text that has none.' },
  pageUp: { keys: ['pageup'], label: 'scroll', help: 'Page through a list, or through text longer than the window.' },
  pageDown: { keys: ['pagedown'], label: 'scroll', help: 'Page through a list, or through text longer than the window.' },
  first: { keys: ['home', 'ctrl+a'], label: 'first/last', help: 'Go to the first or last entry, or to the top or bottom of text.' },
  last: { keys: ['end', 'ctrl+e'], label: 'first/last', help: 'Go to the first or last entry, or to the top or bottom of text.' },
  select: { keys: ['enter'], label: 'select', help: 'Do what the hint says for the selected entry.' },
  next: { keys: ['tab'], label: 'next', help: 'Go to the next or previous field, or the next waiting request.' },
  previous: { keys: ['shift+tab'], label: 'previous', help: 'Go to the next or previous field, or the next waiting request.' },
  toggle: { keys: ['space'], label: 'toggle' },
  /** For the hint of a field of several lines. A terminal that cannot report Shift+Enter still sends Ctrl+J. */
  newline: { keys: ['ctrl+j'], label: EDITING.newline.label },
} as const;

export const KEYMAP = {
  request: {
    ...LIST,
    cancel: { keys: ['esc'], label: 'cancel' },
  },
  surface: {
    ...LIST,
    tabLeft: { keys: ['left'], label: 'period' },
    tabRight: { keys: ['right'], label: 'period' },
    retry: { keys: ['r'], label: 'retry' },
    back: { keys: ['esc'], label: 'back', help: 'Go back one step. From the first step it closes a menu, and denies or cancels what an agent asks.' },
  },
  search: {
    next: { keys: ['enter', 'up'], label: 'next', help: 'While finding, go to the next match, newest first.' },
    previous: { keys: ['shift+enter', 'down'], label: 'previous', help: 'While finding, go back to the previous match.' },
    restart: { keys: ['ctrl+f'], label: 'find' },
    close: { keys: ['esc', 'ctrl+c'], label: 'close' },
  },
  fleet: {
    up: { keys: ['up'], label: 'move' },
    down: { keys: ['down'], label: 'move' },
    open: { keys: ['enter'], label: 'open' },
    stop: { keys: ['x'], label: 'stop' },
    leave: { keys: ['esc'], label: 'back' },
  },
  completion: {
    up: { keys: ['up'], label: 'move' },
    down: { keys: ['down'], label: 'move' },
    pageUp: { keys: ['pageup'], label: 'scroll' },
    pageDown: { keys: ['pagedown'], label: 'scroll' },
    accept: { keys: ['enter'], label: 'accept' },
    complete: { keys: ['tab'], label: 'complete' },
    dismiss: { keys: ['esc'], label: 'dismiss' },
  },
  queued: {
    up: { keys: ['up'], label: 'move' },
    down: { keys: ['down'], label: 'move' },
    edit: { keys: ['enter'], label: 'edit' },
    cancel: { keys: ['ctrl+c'], label: 'cancel' },
    leave: { keys: ['esc'], label: 'back' },
  },
  /** The transcript is scrolled back. */
  browsing: {
    latest: { keys: ['esc'], label: 'latest', help: 'Return to the latest output with your draft intact. Sending a message also returns; typing does not.' },
  },
  composer: {
    send: { keys: ['enter'], label: 'send', help: 'Send the message. While Ally works, it steers the current turn. On an empty prompt, send the messages an interrupt paused.' },
    backgroundAndSend: { keys: ['ctrl+enter'], label: 'background and send', help: 'Move running commands to the background and send the message.' },
    queue: { keys: ['alt+enter'], label: 'queue', help: 'Queue the message as a follow-up for when the turn ends.' },
    recall: { keys: ['alt+up'], label: 'recall queued', help: 'Take back the last queued message to edit or discard it.' },
    up: { keys: ['up'], label: 'history', help: 'Browse earlier prompts. From an empty prompt, Up selects queued messages first. Down opens the list of agents.' },
    down: { keys: ['down'], label: 'history', help: 'Browse earlier prompts. From an empty prompt, Up selects queued messages first. Down opens the list of agents.' },
    complete: { keys: ['tab'], label: 'complete', help: 'Complete a command, path or argument.' },
    mode: { keys: ['shift+tab'], label: 'mode', help: 'Change the permission mode.' },
    background: { keys: ['ctrl+b'], label: 'background', help: 'Move running commands to the background.' },
    find: { keys: ['ctrl+f'], label: 'find', help: 'Find messages and tool results in the loaded conversation.' },
    interrupt: { keys: ['esc'], label: 'interrupt', help: 'Stop the current turn. Queued messages stay and wait for you. In the conversation of an agent, go back to main and let it work.' },
    /** The key above, pressed twice. It resolves as that one. */
    rewind: { keys: ['esc esc'], label: 'rewind', help: 'Go back to an earlier message while Ally is idle, like `/rewind`.' },
  },
  transcript: {
    pageUp: { keys: ['pageup'], label: 'scroll', help: 'Browse the conversation. An open dialog or completion menu uses these keys for its own contents.' },
    pageDown: { keys: ['pagedown'], label: 'scroll', help: 'Browse the conversation. An open dialog or completion menu uses these keys for its own contents.' },
  },
  app: {
    interrupt: { keys: ['ctrl+c'], label: 'interrupt', help: 'Cancel the selected queued message or clear the draft, then stop the current turn or the agent in view, then exit on a second press. In a menu it goes back one step.' },
    details: { keys: ['ctrl+o'], label: 'details', help: 'Show or hide tool output, grouped reads, loaded tools and file diffs.' },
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
  ['backspace', 'backspace'],
  ['delete', 'delete'],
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

function resolve(bindings: Readonly<Record<string, Binding>>, press: KeyPress): string | undefined {
  const name = chord(press);
  return name && Object.entries(bindings).find(([, binding]) => binding.keys.includes(name))?.[0];
}

/** The action a press stands for in a scope, if any. */
export const resolveAction = <S extends Scope>(scope: S, press: KeyPress): Action<S> | undefined =>
  resolve(KEYMAP[scope], press) as Action<S> | undefined;

/** What a press does to the text of a field, if anything. */
export const resolveEditing = (press: KeyPress): EditingAction | undefined => resolve(EDITING, press) as EditingAction | undefined;

/** Whether a scope gives a chord a meaning. */
export const binds = (scope: Scope, name: string): boolean =>
  Object.values<Binding>(KEYMAP[scope]).some(binding => binding.keys.includes(name));

const SHOWN: Readonly<Record<string, string>> = {
  up: '↑', down: '↓', left: '←', right: '→', pageup: 'pgup', pagedown: 'pgdn',
};
const shownChord = (name: string): string => name.split('+').map(part => SHOWN[part] ?? part).join('+');

/** The keys of one or more bindings as they are written on screen: `↑↓`, `pgup/pgdn`, `ctrl+o`. */
export function keyNames(bindings: readonly Binding[]): string {
  const names = bindings.map(binding => shownChord(binding.keys[0]!));
  return names.join(names.every(name => Array.from(name).length === 1) ? '' : '/');
}
