import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import chalk from 'chalk';
import { stripAnsi } from '@utils/terminalText.js';
import { createTheme } from '../../../theme/theme.js';
import { paintSegments, parseInline } from '../inline.js';

const theme = createTheme();
const text = (source: string) => parseInline(source).map(segment => segment.text).join('');

describe('inline Markdown', () => {
  const level = chalk.level;
  beforeAll(() => { chalk.level = 1; });
  afterAll(() => { chalk.level = level; });

  it('styles text and drops the delimiters', () => {
    expect(parseInline('**Build** and `npm run build` plus *note* ~~old~~')).toEqual([
      { text: 'Build', bold: true }, { text: ' and ' }, { text: 'npm run build', code: true, role: 'accent' },
      { text: ' plus ' }, { text: 'note', italic: true }, { text: ' ' }, { text: 'old', strikethrough: true },
    ]);
  });

  it.each(['C:\\new\\table', 'printf "a\\n"', '\\\\server\\share', 's/\\t/ /', "it\\'s"])('shows the code span %s exactly as written', code => {
    expect(text(`see \`${code}\``)).toBe(`see ${code}`);
  });

  it('supports color tags, hard breaks and links', () => {
    const segments = parseInline('<cyan>focus **now**</cyan><br>[docs](https://example.test) <span color="red">bad</span>');
    expect(segments).toEqual([
      { text: 'focus ', role: 'info' }, { text: 'now', role: 'info', bold: true }, { text: '\n' },
      { text: 'docs', role: 'info', underline: true, href: 'https://example.test' }, { text: ' ' }, { text: 'bad', role: 'danger' },
    ]);
    expect(text('a <b> tag')).toBe('a <b> tag');
  });

  it('emits OSC 8 hyperlinks only when asked to', () => {
    const docs = parseInline('see [docs](https://example.test)');
    expect(paintSegments(docs, { theme })).not.toContain('\x1b]8;;');
    const linked = paintSegments(docs, { theme, hyperlinks: true });
    expect(linked).toContain('\x1b]8;;https://example.test\x1b\\docs\x1b]8;;\x1b\\');
    expect(stripAnsi(linked)).toBe('see docs');
  });
});
