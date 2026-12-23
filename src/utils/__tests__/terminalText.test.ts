import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { expandTabsAnsiAware, padAnsiToWidth, stripAnsi, truncateAnsiToWidth, truncateMiddle, visibleLength, wrapAnsiText } from '../terminalText.js';

describe('terminalText', () => {
  it('strips ANSI escape sequences', () => {
    expect(stripAnsi('\x1b[31mred\x1b[39m plain')).toBe('red plain');
  });

  it('calculates visible length without ANSI sequences', () => {
    expect(visibleLength('\x1b[32mconst\x1b[39m value')).toBe(11);
  });

  it('expands tabs while preserving ANSI sequences', () => {
    expect(expandTabsAnsiAware('a\t\x1b[31mb\x1b[39m')).toBe('a   \x1b[31mb\x1b[39m');
    expect(expandTabsAnsiAware('abc\n\tb')).toBe('abc\n    b');
  });

  it('pads styled strings to a visible width', () => {
    const padded = padAnsiToWidth('\x1b[32mok\x1b[39m', 5);

    expect(stripAnsi(padded)).toBe('ok   ');
    expect(visibleLength(padded)).toBe(5);
  });

  it('truncates without cutting ANSI sequences', () => {
    const truncated = truncateAnsiToWidth('\x1b[32mconst value\x1b[39m', 8);

    expect(stripAnsi(truncated)).toBe('const v…');
    expect(visibleLength(truncated)).toBe(8);
    expect(truncated).toContain('\x1b[0m');
  });

  it('counts wide characters as two columns', () => {
    expect(visibleLength('世界')).toBe(4);
  });

  it.each(['✅', '⚡', '👍🏽', '👩‍💻', 'e\u0301', '…', '│'])('measures %s as Ink does', text => {
    expect(visibleLength(text)).toBe(stringWidth(text));
    expect(wrapAnsiText(`${text}${text}`, stringWidth(text))).toEqual([text, text]);
  });

  describe('wrapAnsiText', () => {
    it('wraps at word boundaries, never mid-word', () => {
      expect(wrapAnsiText('hello world foo', 8)).toEqual(['hello', 'world', 'foo']);
      expect(wrapAnsiText('hello world foo', 11)).toEqual(['hello world', 'foo']);
    });

    it('keeps every visual line within the target width', () => {
      const lines = wrapAnsiText('the quick brown fox jumps over the lazy dog', 12);
      for (const line of lines) {
        expect(visibleLength(line)).toBeLessThanOrEqual(12);
      }
    });

    it('hard-breaks words longer than the full width', () => {
      expect(wrapAnsiText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    });

    it('preserves blank lines between hard line breaks', () => {
      expect(wrapAnsiText('a\n\nb', 10)).toEqual(['a', '', 'b']);
    });

    it('ends a style at a break and starts it again on the next row', () => {
      expect(wrapAnsiText('\x1b[1mbold \x1b[31mred words\x1b[39m\x1b[22m end', 5)).toEqual([
        '\x1b[1mbold\x1b[22m',
        '\x1b[1m\x1b[31mred\x1b[22m\x1b[39m',
        '\x1b[1m\x1b[31mwords\x1b[39m\x1b[22m',
        'end',
      ]);
      const link = '\x1b]8;;https://a.test\x1b\\';
      expect(wrapAnsiText(`${link}one two\x1b]8;;\x1b\\`, 3)).toEqual([
        `${link}one\x1b]8;;\x1b\\`, `${link}two\x1b]8;;\x1b\\`]);
    });

    it('does not start a row with the space that no longer fitted', () => {
      expect(wrapAnsiText('full row next', 8)).toEqual(['full row', 'next']);
    });

    it('ignores ANSI sequences when measuring width', () => {
      const wrapped = wrapAnsiText('\x1b[31mhello\x1b[39m world', 5);
      expect(wrapped.map(stripAnsi)).toEqual(['hello', 'world']);
    });

    it('treats wide characters as two columns', () => {
      expect(wrapAnsiText('世界ab', 4)).toEqual(['世界', 'ab']);
    });

    it('preserve mode keeps all characters (concatenation invariant)', () => {
      const input = 'the quick brown fox jumps over';
      for (const width of [4, 7, 10, 15]) {
        const wrapped = wrapAnsiText(input, width, { preserveWhitespace: true });
        expect(wrapped.join('')).toBe(input);
        for (const line of wrapped) {
          expect(visibleLength(line)).toBeLessThanOrEqual(width);
        }
      }
    });

    it('preserve mode keeps a trailing space addressable', () => {
      expect(wrapAnsiText('ab ', 2, { preserveWhitespace: true })).toEqual(['ab', ' ']);
    });

    it('returns the input split on newlines for non-positive width', () => {
      expect(wrapAnsiText('a\nb', 0)).toEqual(['a', 'b']);
    });

    it('does not expand tabs when expandTabs is false', () => {
      expect(wrapAnsiText('a\tb', 10, { expandTabs: false })).toEqual(['a\tb']);
    });
  });
});

describe('terminalText with OSC sequences', () => {
  const link = '\x1b]8;;file:///tmp/a.ts\x1b\\a.ts\x1b]8;;\x1b\\';
  const title = '\x1b]0;session\x07';

  it('treats hyperlinks and titles as zero-width', () => {
    expect(stripAnsi(`read ${link} now${title}`)).toBe('read a.ts now');
    expect(visibleLength(`read ${link}`)).toBe(9);
    expect(padAnsiToWidth(link, 6)).toBe(`${link}  `);
  });

  it('wraps without breaking a hyperlink sequence', () => {
    const lines = wrapAnsiText(`open ${link} please`, 10);

    expect(lines.map(stripAnsi)).toEqual(['open a.ts', 'please']);
    expect(lines[0]).toContain(link);
  });

  it('closes a hyperlink that truncation cuts open', () => {
    const truncated = truncateAnsiToWidth(`\x1b]8;;file:///tmp/long-name.ts\x1b\\long-name.ts\x1b]8;;\x1b\\ tail`, 8);

    expect(stripAnsi(truncated)).toBe('long-na…');
    expect(truncated).toMatch(/long-na\x1b\]8;;\x1b\\…/);
  });
});

describe('truncateMiddle', () => {
  it('leaves text that fits', () => {
    expect(truncateMiddle('src/a.ts', 8)).toBe('src/a.ts');
  });

  it('keeps the file name of a path', () => {
    expect(truncateMiddle('src/ui/components/ConversationStatus.tsx', 30)).toBe('src/ui…/ConversationStatus.tsx');
    expect(truncateMiddle('/Users/ada/code/project-one', 16)).toMatch(/…\/project-one$/);
  });

  it.each([0, 1, 2, 5, 9, 14])('fits %i columns, wide characters included', width => {
    for (const text of ['a/very/long/directory/name.ts', '文件/名称/很长的/文件名.ts', 'x'.repeat(40)])
      expect(visibleLength(truncateMiddle(text, width))).toBeLessThanOrEqual(width);
  });
});
