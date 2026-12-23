/** What counts as typing, wherever typing means something without a text field: a list to filter, or a question to answer in words. */
import { resolveEditing, type EditingAction, type KeyPress } from '../keys/keymap.js';
import { edit, editableText, editorState, onOneLine, type Motion } from './editor.js';

/** The text of a press on one line, or none if it is a key. */
export function typedText({ input, key, pasted }: KeyPress): string {
  const isKey = key.ctrl || key.meta || key.super || key.return || key.escape || key.tab || key.backspace || key.delete;
  return isKey && !pasted ? '' : onOneLine(editableText(input));
}

/** The keys that take something off the end of a text. */
const SHORTEN: Partial<Record<EditingAction, Motion>> = { erase: 'left', cutWord: 'wordLeft', cutToStart: 'lineStart' };

/** What a press makes of a text that is only written at its end, such as a filter. Nothing if the press is another key. */
export function typedOnto(text: string, press: KeyPress): string | undefined {
  const action = resolveEditing(press);
  const to = action && SHORTEN[action];
  if (to) return edit(editorState(text), { type: 'delete', to }).text;
  const added = typedText(press);
  return added ? text + added : undefined;
}
