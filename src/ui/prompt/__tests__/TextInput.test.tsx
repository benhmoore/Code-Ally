import React, { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { KEY, mount } from '../../components/__tests__/helpers/keys.js';
import { editorState } from '../editor.js';
import { TextInput, type TextInputProps } from '../TextInput.js';

const CTRL = { a: '\x01', e: '\x05', k: '\x0b', u: '\x15', w: '\x17', y: '\x19', z: '\x1a', j: '\n' };
const SHIFT_ENTER = '\x1b[13;2u';

function editor(initial = '', props: Partial<TextInputProps> = {}, geometry?: { columns: number; rows: number }) {
  const submitted = vi.fn();
  let value = editorState(initial);
  let set!: (next: typeof value) => void;
  function Controlled() {
    [value, set] = useState(value);
    return <TextInput value={value} onChange={set} onSubmit={() => submitted(value.text)} multiline {...props}/>;
  }
  const press = mount(<Controlled/>, geometry);
  return {
    press, submitted, frame: press.frame,
    /** `|` marks the cursor. */
    text: () => `${value.text.slice(0, value.cursor)}|${value.text.slice(value.cursor)}`,
    replace: (text: string) => set(editorState(text)),
  };
}

it('applies every key of one raw chunk to what the key before it left', async () => {
  const ui = editor('Unicode 試験 🦊 draft');
  await ui.press(`${CTRL.a}${CTRL.e}${CTRL.u}`);
  expect(ui.text()).toBe('|');
  await ui.press('next', KEY.enter);
  expect(ui.submitted).toHaveBeenCalledExactlyOnceWith('next');
});

it('moves and deletes whole characters', async () => {
  const ui = editor('abc👩‍💻🦊');
  await ui.press('\x7f\x7f');
  expect(ui.text()).toBe('abc|');
  await ui.press(`${CTRL.a}${KEY.right}\x7f`);
  expect(ui.text()).toBe('|bc');
});

it('works on the line of the cursor', async () => {
  const ui = editor('one\ntwo\nthree');
  await ui.press(KEY.up, CTRL.a);
  expect(ui.text()).toBe('one\n|two\nthree');
  await ui.press('\x1b[F');
  expect(ui.text()).toBe('one\ntwo|\nthree');
  await ui.press('\x1b[H', CTRL.k);
  expect(ui.text()).toBe('one\n|\nthree');
  await ui.press(CTRL.y, CTRL.u);
  expect(ui.text()).toBe('one\n|\nthree');
});

it('deletes forward, undoes and does it again', async () => {
  const ui = editor('');
  await ui.press('a', 'b', 'c', KEY.left, KEY.left, '\x1b[3~');
  expect(ui.text()).toBe('a|c');
  await ui.press(CTRL.z);
  expect(ui.text()).toBe('a|bc');
  await ui.press('\x1b[122;6u');
  expect(ui.text()).toBe('a|c');
});

it.each([
  ['Shift+Enter', [SHIFT_ENTER]], ['Ctrl+J', [CTRL.j]], ['Ctrl+J with the kitty protocol', ['\x1b[106;5u']],
  ['a backslash and Enter', ['\\', KEY.enter]],
])('adds a line with %s, and sends with Enter', async (_name, keys) => {
  const ui = editor();
  await ui.press('one', ...keys, 'two', KEY.enter);
  expect(ui.submitted).toHaveBeenCalledExactlyOnceWith('one\ntwo');
});

it('has no line breaks in a field of one line, however they arrive', async () => {
  const ui = editor('', { multiline: false });
  await ui.press(KEY.paste('sk-key\n'));
  expect(ui.text()).toBe('sk-key|');
  await ui.press(KEY.paste(' first\r\n\r\nsecond'));
  expect(ui.text()).toBe('sk-key first second|');
  await ui.press('\\', KEY.enter);
  expect(ui.submitted).toHaveBeenCalledExactlyOnceWith('sk-key first second\\');
});

it('takes a text that is put in from outside', async () => {
  const ui = editor('old draft');
  await ui.press(CTRL.u);
  ui.replace('external🦊');
  await ui.press('\x7f');
  expect(ui.text()).toBe('external|');
});

it('puts a character of the mask for each of a secret', async () => {
  const ui = editor('sk-key', { multiline: false, mask: '•' });
  await ui.press();
  expect(ui.frame()).toContain('••••••');
  expect(ui.frame()).not.toContain('sk');
});

it('counts the rows that do not fit where they are, and keeps the prompt beside the text', async () => {
  const ui = editor(Array.from({ length: 9 }, (_, index) => `line ${index}`).join('\n'), { maxVisibleRows: 4, showPrompt: true });
  await ui.press();
  expect(ui.frame().trimEnd()).toBe('  ↑ 6 more\n> line 6\n  line 7\n  line 8');
  await ui.press(...Array(4).fill(KEY.up));
  expect(ui.text()).toContain('line 4|');
  expect(ui.frame().trimEnd().split('\n').map(line => line.trimEnd())).toEqual(['  ↑ 4 more', '> line 4', '  line 5', '  ↓ 3 more']);
  await ui.press(...Array(4).fill(KEY.up));
  expect(ui.frame().trimEnd().split('\n').map(line => line.trimEnd())).toEqual(['> line 0', '  line 1', '  line 2', '  ↓ 6 more']);
});

it('starts every row of a long line in the same column', async () => {
  const ui = editor('this is a longer draft that wraps over the end of the row', { showPrompt: true, bordered: true }, { columns: 36, rows: 24 });
  await ui.press();
  const [, first, second] = ui.frame().split('\n');
  expect(first).toMatch(/^│ > this /);
  expect(second).toMatch(/^│ {3}\S/);
});
