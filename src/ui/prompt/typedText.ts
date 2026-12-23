/** What counts as typing, wherever typing means something without a text field: a list to filter, or a question to answer in words. */
import type { KeyPress } from '../keys/keymap.js';
import { editableText, onOneLine } from './editor.js';

/** The text of a press on one line, or none if it is a key. */
export function typedText({ input, key, pasted }: KeyPress): string {
  const isKey = key.ctrl || key.meta || key.super || key.return || key.escape || key.tab || key.backspace || key.delete;
  return isKey && !pasted ? '' : onOneLine(editableText(input));
}
