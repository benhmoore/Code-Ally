/** Editing text, without anything that draws it. Positions are indexes into the text and never split a character. */
import { stripAnsi, visibleLength, wrapAnsiText } from '@utils/terminalText.js';

export interface Caret {
  readonly text: string;
  readonly cursor: number;
}

export interface EditorState extends Caret {
  /** What the text was before each change, the last one at the end. */
  readonly undo: readonly Caret[];
  readonly redo: readonly Caret[];
  /** What was cut last, for yank. */
  readonly kill: string;
  /** Characters are being typed one after another, which is undone a word at a time. */
  readonly typing?: boolean;
}

export type Motion = 'left' | 'right' | 'wordLeft' | 'wordRight' | 'lineStart' | 'lineEnd';

/** A part of the text that is deleted as a whole. */
export interface Span { readonly start: number; readonly end: number }

export type EditAction =
  | { type: 'move'; to: Motion }
  | { type: 'moveTo'; cursor: number }
  | { type: 'type' | 'insert'; text: string }
  /** `atoms` are the spans no part of which may be left behind. */
  | { type: 'delete' | 'cut'; to: Motion; atoms?: readonly Span[] }
  /** Put other text in place of all of it. Undo brings it back. */
  | { type: 'replace'; text: string; cursor?: number }
  | { type: 'yank' | 'undo' | 'redo' };

const MAX_UNDO = 200;

export const editorState = (text = ''): EditorState => ({ text, cursor: text.length, undo: [], redo: [], kill: '' });
export const EMPTY_EDITOR = editorState();

/**
 * Make terminal input safe for an editor that budgets one cell per character:
 * no ANSI sequences, tabs (wider than the one column they would be counted as)
 * or control characters other than newline.
 */
export const editableText = (input: string): string =>
  stripAnsi(input.replace(/\r\n?/g, '\n'))
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

/** Text for a field of one line. A pasted line often brings its line break along. */
export const onOneLine = (text: string): string => text.replace(/^\n+|\n+$/g, '').replace(/\n+/g, ' ');

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const lineStart = (text: string, cursor: number): number => cursor > 0 ? text.lastIndexOf('\n', cursor - 1) + 1 : 0;
const lineEnd = (text: string, cursor: number): number => {
  const end = text.indexOf('\n', cursor);
  return end < 0 ? text.length : end;
};

/** Where the character before a place begins. Only its line has to be looked at. */
export function previousBoundary(text: string, cursor: number): number {
  const start = lineStart(text, cursor);
  if (start === cursor) return Math.max(0, cursor - 1);
  return start + graphemes.segment(text.slice(start, cursor)).containing(cursor - start - 1)!.index;
}

/** Where the character after a place ends. */
export function nextBoundary(text: string, cursor: number): number {
  const end = lineEnd(text, cursor);
  if (end === cursor) return Math.min(text.length, cursor + 1);
  const [first] = graphemes.segment(text.slice(cursor, end));
  return cursor + first!.segment.length;
}

function target(text: string, cursor: number, to: Motion): number {
  switch (to) {
    case 'left': return previousBoundary(text, cursor);
    case 'right': return nextBoundary(text, cursor);
    case 'wordLeft': {
      // Step by step: a pattern for the end of a text is tried from every place in it.
      let start = text.slice(0, cursor).trimEnd().length;
      while (start > 0 && /\S/.test(text[start - 1]!)) start--;
      const boundary = snap(text, start);
      return boundary === cursor && start < cursor ? previousBoundary(text, cursor) : boundary;
    }
    case 'wordRight': return snap(text, cursor + /^\S*\s*/.exec(text.slice(cursor))![0].length);
    case 'lineStart': return lineStart(text, cursor);
    case 'lineEnd': return lineEnd(text, cursor);
  }
}

/** The end of the text to delete. At the edge of a line that is the line break, so that a repeated key goes on. */
function deletionTarget(text: string, cursor: number, to: Motion): number {
  const end = target(text, cursor, to);
  if (end !== cursor) return end;
  if (to === 'lineStart') return Math.max(0, cursor - 1);
  return to === 'lineEnd' ? Math.min(text.length, cursor + 1) : end;
}

/** Edits can join previously separate characters, e.g. when inserting a joiner. */
function snap(text: string, position: number): number {
  const at = Math.max(0, Math.min(text.length, position));
  if (!at || at === text.length || (text.charCodeAt(at - 1) < 128 && text.charCodeAt(at) < 128)) return at;
  const start = lineStart(text, at);
  const part = graphemes.segment(text.slice(start, lineEnd(text, at))).containing(at - start);
  return part && part.index + start !== at ? start + part.index + part.segment.length : at;
}

function change(state: EditorState, text: string, cursor: number, typing = false): EditorState {
  cursor = snap(text, cursor);
  if (text === state.text) return cursor === state.cursor ? state : { ...state, cursor, typing: false };
  const before: Caret = { text: state.text, cursor: state.cursor };
  return {
    ...state, text, cursor, typing,
    undo: typing && state.typing ? state.undo : [...state.undo, before].slice(-MAX_UNDO),
    redo: [],
  };
}

const insert = (state: EditorState, text: string, typing = false): EditorState =>
  change(state, state.text.slice(0, state.cursor) + text + state.text.slice(state.cursor), state.cursor + text.length, typing);

export function edit(state: EditorState, action: EditAction): EditorState {
  const { text, cursor, undo, redo } = state;
  switch (action.type) {
    case 'move': return { ...state, cursor: target(text, cursor, action.to), typing: false };
    case 'moveTo': return { ...state, cursor: snap(text, action.cursor), typing: false };
    // A space ends the word that undo takes back.
    case 'type': return { ...insert(state, action.text, true), typing: /\S/.test(action.text) };
    case 'insert': return insert(state, action.text);
    case 'delete':
    case 'cut': {
      const end = deletionTarget(text, cursor, action.to);
      let [from, until] = end < cursor ? [end, cursor] : [cursor, end];
      if (from === until) return state;
      for (const atom of action.atoms ?? []) {
        if (atom.start < until && atom.end > from) [from, until] = [Math.min(from, atom.start), Math.max(until, atom.end)];
      }
      const next = change(state, text.slice(0, from) + text.slice(until), from);
      return action.type === 'cut' ? { ...next, kill: text.slice(from, until) } : next;
    }
    case 'replace': return change(state, action.text, action.cursor ?? action.text.length);
    case 'yank': return state.kill ? insert(state, state.kill) : state;
    case 'undo': {
      const previous = undo.at(-1);
      return previous ? { ...state, ...previous, undo: undo.slice(0, -1), redo: [...redo, { text, cursor }], typing: false } : state;
    }
    case 'redo': {
      const next = redo.at(-1);
      return next ? { ...state, ...next, redo: redo.slice(0, -1), undo: [...undo, { text, cursor }], typing: false } : state;
    }
  }
}

/** A row on screen: the part of the text it shows, without the line break that ends it. */
export type Row = Span;

/**
 * Lay text out in rows. Wrapping keeps every character, so a place in the text
 * is a place on screen. A cursor behind a full row gets a row of its own.
 */
export function layoutRows({ text, cursor }: Caret, width: number): Row[] {
  const rows: Row[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    const parts = line ? wrapAnsiText(line, Math.max(1, width), { preserveWhitespace: true, expandTabs: false }) : [''];
    for (const part of parts) {
      rows.push({ start, end: start + part.length });
      start += part.length;
    }
    if (cursor === start && line && visibleLength(parts.at(-1)!) >= width) rows.push({ start, end: start });
    start += 1;
  }
  return rows;
}

/** The row of the cursor. Where a line wraps, that is the beginning of the row after. */
export function rowOf(rows: readonly Row[], cursor: number): number {
  const row = rows.findIndex(({ start, end }, index) => cursor >= start && (cursor < end || (cursor === end && rows[index + 1]?.start !== end)));
  return row < 0 ? rows.length - 1 : row;
}

/** The place above or below the cursor, or undefined at the first and last row. */
export function verticalTarget(text: string, rows: readonly Row[], cursor: number, step: -1 | 1): number | undefined {
  const current = rowOf(rows, cursor);
  const next = rows[current + step];
  if (!next) return undefined;
  let remaining = visibleLength(text.slice(rows[current]!.start, cursor));
  for (const { segment, index } of graphemes.segment(text.slice(next.start, next.end))) {
    remaining -= visibleLength(segment);
    if (remaining < 0) return next.start + index;
  }
  // A wrapped row's end belongs to the row below.
  return rows[current + step + 1]?.start === next.end ? previousBoundary(text, next.end) : next.end;
}
