import { describe, expect, it, vi } from 'vitest';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { stripAnsi } from '@utils/terminalText.js';
import { markdown } from '../../transcript/markdown/inline.js';
import { IncrementalBlocks, presentableMarkdown } from '../streamingMarkdown.js';
import { IncrementalHighlight } from '../incrementalHighlight.js';

/** Everything except `raw`, whose trailing newlines depend on where a parse starts. */
const convert = (tokens: Parameters<ConstructorParameters<typeof IncrementalBlocks<string>>[0]>[0]) =>
  tokens.map(token => JSON.stringify(token));

const FRAGMENTS = ['text', '# Title', '- item', '- ', '-', '1. one', '2', '2. two', '  nested', '    indented', '> quote',
  '```ts', '```', '~~~', '***', '---', '#', '#tag', '| a | b |', '|---|---|', '| 1 | 2 |', '<div>', '</div>', '<!-- note',
  '-->', '[ref]: https://example.com', '[ref]', '**bold**', '* star', '+ plus', '[ ] task', '\t', ' ', '1986. A year', '$$', '\\[ x', '\\] y', 'a \\(b\\)'];

function random(seed: number) {
  return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
}

describe('IncrementalBlocks', () => {
  it('matches a full parse at every step of random documents', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const newline = seed % 5 === 0 ? '\r\n' : '\n';
      const source = Array.from({ length: 14 }, () =>
        FRAGMENTS[Math.floor(next() * FRAGMENTS.length)]! + newline.repeat(next() < 0.45 ? 2 : 1)).join('');
      const blocks = new IncrementalBlocks(convert);
      for (let end = 1; end <= source.length; end += 1 + Math.floor(next() * 4)) {
        const partial = source.slice(0, end);
        const normalized = partial.replace(/\r$/, '').replace(/\r\n/g, '\n');
        expect(blocks.parse(partial), JSON.stringify(partial)).toEqual(convert(markdown.lexer(normalized)));
      }
    }
  });

  it('reuses finished blocks and lexes only what follows them', () => {
    const blocks = new IncrementalBlocks(tokens => tokens.map(token => ({ raw: token.raw })));
    const finished = Array.from({ length: 50 }, (_, index) => `Paragraph ${index}\n\n`).join('');
    const before = blocks.parse(`${finished}tail\n`);
    const lexer = vi.spyOn(markdown, 'lexer');
    const after = blocks.parse(`${finished}tail\nmore`);
    expect(lexer.mock.calls[0]?.[0]).toBe('tail\nmore');
    lexer.mockRestore();
    expect(after[0]).toBe(before[0]);
    expect(after[98]).toBe(before[98]);
  });

  it('starts over when the text is replaced', () => {
    const blocks = new IncrementalBlocks(convert);
    blocks.parse('one\n\ntwo\n\nthree\n');
    expect(blocks.parse('other')).toEqual(convert(markdown.lexer('other')));
  });
});

describe('presentableMarkdown', () => {
  it.each([
    ['text\n-', 'text'], ['text\n- item', 'text\n- item'], ['a\n\n1.', 'a'], ['a\n\n**', 'a'], ['a\n\n```t', 'a'],
    ['a\n\n```ts\nx', 'a\n\n```ts\nx'], ['a\n\n| h', 'a'], ['a\n\n| h | i |\n', 'a'], ['a\n\n| h | i |\n|--', 'a'],
    ['| h | i |\n|---|---|\n', '| h | i |\n|---|---|'], ['| h |\n|---|\n| 1', '| h |\n|---|'], ['plain', 'plain'], ['-', ''],
  ])('shows %j as %j', (source, shown) => expect(presentableMarkdown(source)).toBe(shown));
});

describe('IncrementalHighlight', () => {
  it('keeps a comment open across a cached boundary without repeating the prefix', () => {
    const highlighter = new SyntaxHighlighter();
    vi.spyOn(highlighter, 'highlight').mockImplementation(code => code.replace('/*', '\x1b[32m/*').replace('*/', '*/\x1b[39m'));
    const incremental = new IncrementalHighlight();
    const prefix = 'line\n'.repeat(20) + '/* start\n';
    incremental.highlight(prefix, 'ts', highlighter);
    const painted = incremental.highlight(prefix + 'end */', 'ts', highlighter);
    expect(stripAnsi(painted)).toBe(prefix + 'end */');
    expect(painted).toContain('\n\x1b[32mend */\x1b[39m');
  });

  it('keeps the code intact, bounds repeated work and leaves the shared cache alone', () => {
    const highlighter = new SyntaxHighlighter();
    const run = vi.spyOn(highlighter, 'highlight');
    const incremental = new IncrementalHighlight();
    const lines = Array.from({ length: 400 }, (_, index) => `const value${index} = "${index}"; // note`);
    for (let count = 1; count <= lines.length; count++) {
      const code = lines.slice(0, count).join('\n');
      expect(stripAnsi(incremental.highlight(code, 'ts', highlighter))).toBe(code);
    }
    expect(run.mock.calls.every(([, options]) => options?.transient)).toBe(true);
    const work = run.mock.calls.reduce((sum, [code]) => sum + code.split('\n').length, 0);
    const fullWork = lines.length * (lines.length + 1) / 2;
    expect(work).toBeLessThan(fullWork / 4);
  });

  it('starts over when the code or language changes', () => {
    const highlighter = new SyntaxHighlighter();
    const incremental = new IncrementalHighlight();
    incremental.highlight('const a = 1;\n'.repeat(60), 'ts', highlighter);
    expect(stripAnsi(incremental.highlight('def a():\n  pass', 'python', highlighter))).toBe('def a():\n  pass');
  });
});
