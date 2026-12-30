import { describe, expect, it } from 'vitest';
import {
  edit, editableText, editorState, layoutRows, nextBoundary, previousBoundary, rowOf, verticalTarget, type EditAction, type EditorState,
} from '../editor.js';

/** `|` marks the cursor. */
const at = (marked: string): EditorState => ({ ...editorState(marked.replace('|', '')), cursor: marked.indexOf('|') });
const show = ({ text, cursor }: { text: string; cursor: number }) => `${text.slice(0, cursor)}|${text.slice(cursor)}`;
const run = (state: EditorState, ...actions: EditAction[]) => actions.reduce(edit, state);
const type = (state: EditorState, text: string) => run(state, ...Array.from(text, character => ({ type: 'type' as const, text: character })));

describe('moving', () => {
  it('keeps edits and explicit positions on grapheme boundaries', () => {
    const joined = edit(at('👩|💻'), { type: 'insert', text: '\u200d' });
    expect(show(joined)).toBe('👩‍💻|');
    for (let cursor = 1; cursor < joined.text.length; cursor++) {
      const moved = edit(joined, { type: 'moveTo', cursor });
      expect(edit(moved, { type: 'delete', to: 'left' }).text).toBe('');
    }
  });

  it.each([
    ['lineStart', 'one\ntw|o\nthree', 'one\n|two\nthree'],
    ['lineStart', 'one\n|two', 'one\n|two'],
    ['lineEnd', 'one\nt|wo\nthree', 'one\ntwo|\nthree'],
    ['lineEnd', 'one|\ntwo', 'one|\ntwo'],
    ['wordLeft', 'one two|', 'one |two'],
    ['wordLeft', 'one |two', '|one two'],
    ['wordRight', 'on|e two', 'one |two'],
    ['left', 'one\n|two', 'one|\ntwo'],
    ['right', 'one|\ntwo', 'one\n|two'],
    ['left', '|one', '|one'],
    ['right', 'one|', 'one|'],
  ] as const)('%s from %j', (to, before, after) => {
    expect(show(edit(at(before), { type: 'move', to }))).toBe(after);
  });

  it('goes back a word at once in a line without spaces, such as an encoded file', () => {
    const text = `${'x'.repeat(100_000)} y`;
    const start = performance.now();
    expect(edit(editorState(text), { type: 'move', to: 'wordLeft' }).cursor).toBe(100_001);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('keeps row edges, word cuts and explicit offsets on whole characters', () => {
    const clusters = ['界', '👩‍'.repeat(30) + '💻', '\u0600a', ' \u0301', '🇩🇪', 'é'];
    for (const cluster of clusters) {
      const state = editorState(cluster);
      for (const width of [1, 2, 3, 8]) {
        expect(layoutRows(state, width)[0]).toEqual({ start: 0, end: cluster.length });
      }
      for (let cursor = 1; cursor < cluster.length; cursor++) {
        expect(edit(state, { type: 'moveTo', cursor }).cursor).toBe(cluster.length);
      }
      expect(edit(state, { type: 'cut', to: 'wordLeft' }).kill).toBe(cluster);
      expect(edit({ ...state, cursor: 0 }, { type: 'cut', to: 'wordRight' }).kill).toBe(cluster);
    }
  });

  it('never stops inside a character', () => {
    const family = '👩‍👩‍👧';
    expect(show(edit(at(`a${family}|b`), { type: 'move', to: 'left' }))).toBe(`a|${family}b`);
    expect(show(edit(at(`a|${family}b`), { type: 'move', to: 'right' }))).toBe(`a${family}|b`);
    expect(previousBoundary('e\u0301', 2)).toBe(0);
    expect(nextBoundary('🇩🇪🇫🇷', 0)).toBe(4);
  });
});

describe('deleting', () => {
  it.each([
    ['left', 'ab|c', 'a|c'],
    ['right', 'ab|c', 'ab|'],
    ['right', 'a|👩‍💻b', 'a|b'],
    ['right', 'abc|', 'abc|'],
    ['wordLeft', 'one two |x', 'one |x'],
    ['wordRight', 'one |two x', 'one |x'],
    ['lineStart', 'one\ntw|o', 'one\n|o'],
    ['lineEnd', 'on|e\ntwo', 'on|\ntwo'],
  ] as const)('to the %s of %j', (to, before, after) => {
    expect(show(edit(at(before), { type: 'delete', to }))).toBe(after);
  });

  it('goes on through the line break when the key is repeated at the edge of a line', () => {
    const cut = (to: 'lineStart' | 'lineEnd') => ({ type: 'cut' as const, to });
    expect(show(run(at('one\ntwo|'), cut('lineStart'), cut('lineStart'), cut('lineStart')))).toBe('|');
    expect(show(run(at('|one\ntwo'), cut('lineEnd'), cut('lineEnd')))).toBe('|two');
  });

  it('takes the whole of a part that belongs together', () => {
    const atoms = [{ start: 2, end: 12 }];
    expect(show(edit(at('a [Image #1]| b'), { type: 'delete', to: 'left', atoms }))).toBe('a | b');
    expect(show(edit(at('a |[Image #1] b'), { type: 'delete', to: 'right', atoms }))).toBe('a | b');
    expect(show(edit(at('a [Image #1]| b'), { type: 'cut', to: 'wordLeft', atoms }))).toBe('a | b');
    expect(show(edit(at('a| [Image #1]'), { type: 'delete', to: 'left', atoms }))).toBe('| [Image #1]');
  });

  it('puts back what was cut last, and only what was cut', () => {
    const cut = edit(at('one two|'), { type: 'cut', to: 'wordLeft' });
    expect(show(run(cut, { type: 'delete', to: 'left' }, { type: 'yank' }, { type: 'yank' }))).toBe('onetwotwo|');
    expect(edit(at('a|'), { type: 'yank' })).toEqual(at('a|'));
  });
});

describe('undo', () => {
  it('takes typing back a word at a time, and brings it back', () => {
    const typed = type(editorState(), 'fix the bug');
    const undone = run(typed, { type: 'undo' });
    expect(show(undone)).toBe('fix the |');
    expect(show(run(undone, { type: 'undo' }, { type: 'undo' }))).toBe('|');
    expect(show(run(undone, { type: 'undo' }, { type: 'redo' }, { type: 'redo' }))).toBe('fix the bug|');
    expect(edit(editorState(), { type: 'undo' })).toEqual(editorState());
  });

  it('starts a new step after a move or a paste', () => {
    const moved = type(run(type(editorState(), 'ab'), { type: 'move', to: 'left' }), 'x');
    expect(show(edit(moved, { type: 'undo' }))).toBe('a|b');
    const pasted = run(type(editorState(), 'ab'), { type: 'insert', text: 'cd' });
    expect(show(edit(pasted, { type: 'undo' }))).toBe('ab|');
  });

  it('brings back a text that was replaced, with its cursor', () => {
    const cleared = edit(at('a dra|ft'), { type: 'replace', text: '' });
    expect(cleared.text).toBe('');
    expect(show(edit(cleared, { type: 'undo' }))).toBe('a dra|ft');
  });

  it('forgets what was undone once something else is written', () => {
    const state = type(run(type(editorState(), 'one'), { type: 'undo' }), 'two');
    expect(show(edit(state, { type: 'redo' }))).toBe('two|');
  });
});

it('keeps control characters and escape sequences out of the text', () => {
  expect(editableText('a\r\nb\rc\td\x1b[31me\x07')).toBe('a\nb\nc    de');
});

describe('rows', () => {
  it('shows every character, so that a place in the text is a place on screen', () => {
    const text = 'the quick  brown fox\n\njumps 界界界界';
    const rows = layoutRows({ text, cursor: 0 }, 8);
    expect(rows.map(({ start, end }) => text.slice(start, end)).join('')).toBe(text.replace(/\n/g, ''));
    expect(rows.some(({ start, end }) => start === end)).toBe(true);
  });

  it('gives a cursor behind a full row a row of its own', () => {
    expect(layoutRows({ text: 'abcd', cursor: 4 }, 4)).toHaveLength(2);
    expect(layoutRows({ text: 'abcd', cursor: 3 }, 4)).toHaveLength(1);
  });

  it('moves up and down in what is on screen, and not past it', () => {
    const vertical = (marked: string, step: -1 | 1, width = 20) => {
      const { text, cursor } = at(marked);
      const next = verticalTarget(text, layoutRows({ text, cursor }, width), cursor, step);
      return next === undefined ? undefined : show({ text, cursor: next });
    };
    expect(vertical('one\nthree|', -1)).toBe('one|\nthree');
    expect(vertical('on|e\nthree', 1)).toBe('one\nth|ree');
    expect(vertical('on|e\nthree', -1)).toBeUndefined();
    expect(vertical('one\nth|ree', 1)).toBeUndefined();
    expect(vertical('界|x\nabc', 1)).toBe('界x\nab|c');
    expect(vertical('👩‍💻|x\nabc', 1)).toBe('👩‍💻x\nab|c');
    expect(vertical('ab|c\n👩‍💻x', 1)).toBe('abc\n👩‍💻|x');
    expect(vertical('áx\na|bc', -1)).toBe('á|x\nabc');
    // Within one long line, and never into the middle of a character.
    expect(vertical('ab|cdefgh', 1, 4)).toBe('abcdef|gh');
    expect(vertical('a|bc\n👩‍💻x', 1)).toBe('abc\n|👩‍💻x');
  });

  it('puts the end of a wrapped row at the beginning of the next', () => {
    const rows = layoutRows({ text: 'abcdefgh', cursor: 4 }, 4);
    expect(rowOf(rows, 4)).toBe(1);
    expect(rowOf(rows, 3)).toBe(0);
  });
});
