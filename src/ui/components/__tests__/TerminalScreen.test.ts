import { describe, expect, it } from 'vitest';

import { TerminalKeyboard, TerminalScreen, verticalShift } from './helpers/TerminalScreen.js';

describe('TerminalScreen', () => {
  it('records text and scrolls on newline', () => {
    const screen = new TerminalScreen(10, 3);
    screen.write('one\n');
    screen.write('two\n');
    screen.write('three\n');
    expect(screen.screen).toEqual(['two', 'three', '']);
    screen.write('four');
    expect(screen.screen).toEqual(['two', 'three', 'four']);
  });

  it('moves the cursor and erases with K and J', () => {
    const screen = new TerminalScreen(10, 2);
    screen.write('abcdef\n');
    screen.write('\x1b[1;3H'); // row 1, col 3
    screen.write('\x1b[K'); // erase from cursor to end of line
    expect(screen.screen).toEqual(['ab', '']);

    screen.write('\x1b[2J'); // whole screen
    expect(screen.screen).toEqual(['', '']);

    screen.write('xyz');
    screen.write('\x1b[1;1H');
    screen.write('\x1b[J'); // erase from cursor down
    expect(screen.screen).toEqual(['', '']);

    screen.write('123');
    screen.write('\n');
    screen.write('456');
    screen.write('\x1b[2H'); // row 2, column 1
    screen.write('\x1b[3C'); // right 3 (x = 3)
    screen.write('\x1b[1K'); // erase to start of line inclusive
    expect(screen.screen).toEqual(['123', '']);
  });

  it('produces a single frame while in synchronized output', () => {
    const screen = new TerminalScreen(10, 2);
    screen.write('\x1b[?2026h');
    expect(screen.frames).toEqual([]);
    screen.write('first\nsecond');
    expect(screen.frames).toEqual([]);
    screen.write('\x1b[?2026l');
    expect(screen.frames).toHaveLength(1);
    expect(screen.frames[0]).toEqual(['first', 'second']);
  });

  it('does not add a frame when the screen is unchanged', () => {
    const screen = new TerminalScreen(10, 1);
    screen.write('hello');
    expect(screen.frames).toHaveLength(1);
    screen.write('\rhello'); // repaints the same cells
    screen.write('');
    expect(screen.frames).toHaveLength(1);
    screen.write(' world');
    expect(screen.frames).toHaveLength(2);
  });

  it('ignores OSC and SGR sequences', () => {
    const screen = new TerminalScreen(10, 1);
    screen.write('\x1b]0;Title\x07\x1b]8;;http://example.com\x1b\\\x1b[1;31mok\x1b[0m');
    expect(screen.screen).toEqual(['ok']);
    expect(screen.frames).toHaveLength(1);
  });

  it('keeps the last column when a style ends after a full-width line', () => {
    const screen = new TerminalScreen(4, 2);
    screen.write('\x1b[1mabcd\x1b[0m\nnext');
    expect(screen.screen).toEqual(['abcd', 'next']);
    screen.write('\x1b[1;1Habcd\x1b[0mx');
    expect(screen.screen).toEqual(['abcd', 'xext']);
  });

  it('provides a keyboard stand-in', () => {
    const keyboard = new TerminalKeyboard();
    expect(keyboard.isTTY).toBe(true);
    expect(keyboard.setRawMode()).toBe(keyboard);
    expect(keyboard.ref()).toBe(keyboard);
    expect(keyboard.unref()).toBe(keyboard);
  });
});

describe('verticalShift', () => {
  const line = (text: string): string => `  ${text}`;

  it('detects content that moved up', () => {
    const before = [line('aaaa'), line('bbbb'), line('cccc'), line('dddd')];
    const after = [line('bbbb'), line('cccc'), line('dddd'), line('eeee')];
    expect(verticalShift(before, after)).toBe(-1);
  });

  it('returns 0 when nothing moved', () => {
    const before = [line('aaaa'), line('bbbb'), line('cccc')];
    const after = [line('aaaa'), line('bbbb'), line('cccc')];
    expect(verticalShift(before, after)).toBe(0);
  });

  it('ignores duplicate and short lines', () => {
    const before = ['duplicated', 'duplicated', line('aaaa'), line('bbbb')];
    const after = [line('zzzz'), line('aaaa'), line('bbbb'), 'duplicated'];
    expect(verticalShift(before, after)).toBe(-1);
    const noUnique = ['duplicated', 'duplicated'];
    expect(verticalShift(noUnique, noUnique)).toBeUndefined();
  });

  it('returns undefined when no line is shared', () => {
    const before = [line('aaaa'), line('bbbb')];
    const after = [line('cccc'), line('dddd')];
    expect(verticalShift(before, after)).toBeUndefined();
  });
});
