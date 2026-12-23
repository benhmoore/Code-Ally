import { describe, expect, it } from 'vitest';
import { mathText } from '../math.js';
import { parseInline } from '../inline.js';
import { parseMarkdown } from '../blocks.js';

const text = (source: string) => parseInline(source).map(segment => segment.text).join('');

describe('mathText', () => {
  it.each([
    ['A \\subseteq B', 'A ⊆ B'],
    ['A \\subset B', 'A ⊂ B'],
    ['\\infty \\in \\int', '∞ ∈ ∫'],
    ['\\leftrightarrow \\leftarrow', '↔ ←'],
    ['\\frac{a}{b}', 'a/b'],
    ['\\frac{x^{2}}{\\sqrt{y}}', '(x^2)/(√y)'],
    ['x^{n+1}_{i}', 'x^(n+1)_i'],
    ['\\sqrt{a+b}', '√(a+b)'],
    ['\\text{if } x \\le 1', 'if  x ≤ 1'],
    ['\\left( \\log n \\right)', '( log n )'],
    ['50\\% \\{a\\}', '50% {a}'],
  ])('reads %s as %s', (source, shown) => expect(mathText(source)).toBe(shown));

  it.each(['\\mathfrak{g}', '\\begin{matrix}', '\\frac{a', '\\unknowncommand x', 'x^{2'])('leaves %s as typed', source => {
    expect(mathText(source)).toBe(source);
  });
});

describe('formulas in Markdown', () => {
  it.each([
    ['so \\(A \\subseteq B\\) holds', 'so A ⊆ B holds'],
    ['so $$a_i \\times b_i$$ holds', 'so a_i × b_i holds'],
    ['\\[x \\leq y\\] here', 'x ≤ y here'],
    ['**bold \\(\\alpha\\)**', 'bold α'],
    ['so $a \\subseteq b$ and $$\\sum_{i=0}^{n} x_i^2$$ hold', 'so a ⊆ b and ∑_(i=0)^n x_i^2 hold'],
    ['from $x_0$, $x^2$', 'from x_0, x^2'],
  ])('shows %s', (source, shown) => expect(text(source)).toBe(shown));

  it('keeps emphasis marks inside a formula out of the text around it', () => {
    expect(text('$$a_1 * b_2$$ and $$c_1 * d_2$$')).toBe('a_1 * b_2 and c_1 * d_2');
  });

  it.each([
    'costs $5 and $10', 'costs $5_000 and $10^3', 'is $ x^2 $ or $x^2 $', 'copy $FILE_NAME to $HOME_DIR/$OUT_DIR',
    '$FOO_BAR/$BAZ and $A_B:$C_D', '$n$ alone', 'one $x^2\nand$ two',
  ])('leaves the dollars of %s', source => expect(text(source)).toBe(source));

  it('leaves code alone', () => {
    expect(text('run `echo $$ \\alpha \\(x\\) $$`')).toBe('run echo $$ \\alpha \\(x\\) $$');
    expect(parseMarkdown('```sh\nkill $$ && echo $$\n```')).toEqual([{ type: 'code', text: 'kill $$ && echo $$', language: 'sh' }]);
  });

  it('leaves delimiters that do not form a pair', () => {
    expect(text('costs $$ and nothing else')).toBe('costs $$ and nothing else');
  });

  it('gives a formula of its own lines a block', () => {
    expect(parseMarkdown('Then\n\\[\na = b \\\\\nc = d\n\\]\nis true')).toEqual([
      { type: 'prose', segments: [{ text: 'Then' }] },
      { type: 'prose', segments: [{ text: 'a = b\n\nc = d' }] },
      { type: 'prose', segments: [{ text: 'is true' }] },
    ]);
  });
});
