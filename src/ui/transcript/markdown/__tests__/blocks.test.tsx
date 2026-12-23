import React from 'react';
import { describe, expect, it } from 'vitest';
import { stripAnsi, visibleLength } from '@utils/terminalText.js';
import { renderToString } from '../../../components/__tests__/helpers/keys.js';
import { CopyMarksContext, createCopyMarks } from '../../../contexts/CopyMarksContext.js';
import { parseRendered, selectedText } from '../../../utils/textSelection.js';
import { MarkdownText } from '../blocks.js';

const lines = (content: string, width = 40) =>
  stripAnsi(renderToString(<MarkdownText content={content} width={width}/>, { columns: width })).split('\n').map(line => line.trimEnd());

/** All of it, as a drag over the whole reply copies it. */
const copy = (content: string, width = 40) => {
  const text = parseRendered(renderToString(
    <CopyMarksContext.Provider value={createCopyMarks()}><MarkdownText content={content} width={width}/></CopyMarksContext.Provider>,
    { columns: width }));
  return selectedText(text.rows.map((_, row) => ({ text, row, from: 0, to: width })));
};

const LONG = 'one two three four five six seven eight nine ten';

describe('lists', () => {
  it('starts numbering where the text does and lines numbers up', () => {
    expect(lines('9. nine\n10. ten\n11. eleven')).toEqual(['   9. nine', '  10. ten', '  11. eleven']);
  });

  it('draws one box for a task, in tight and loose lists', () => {
    expect(lines('- [x] done\n- [ ] open')).toEqual(['  ☑ done', '  ☐ open']);
    expect(lines('1. [x] done\n\n2. [ ] open')).toEqual(['  ☑ done', '  ☐ open']);
  });

  it('aligns wrapped text and nested blocks with the text of their item', () => {
    expect(lines(`- ${LONG}\n  - ${LONG}\n\n    \`\`\`\n    code\n    \`\`\``, 32)).toEqual([
      '  • one two three four five six',
      '    seven eight nine ten',
      '    • one two three four five',
      '      six seven eight nine ten',
      '',
      '      ┌─ code ─────────────────┐',
      '      │ code                   │',
      '      └────────────────────────┘',
    ]);
  });

  it('puts air between items only when one has several paragraphs', () => {
    expect(lines('- a\n\n- b')).toEqual(['  • a', '  • b']);
    expect(lines('- a\n\n  more\n\n- b')).toEqual(['  • a', '', '    more', '', '  • b']);
  });

  it('aligns outlines that models draw themselves', () => {
    expect(lines('**Build**\n  • one two three four five six', 22)).toEqual(['Build', '  • one two three four', '    five six']);
  });
});

describe('quotes', () => {
  it('draws what they contain behind a bar, on every row', () => {
    const quoted = lines(`> **Note** ${LONG}\n>\n> - ${LONG}\n>\n> > deeper\n>\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n>\n> \`\`\`ts\n> x\n> \`\`\``, 30);
    expect(quoted).toEqual([
      '│ Note one two three four five',
      '│ six seven eight nine ten',
      '│',
      '│ • one two three four five',
      '│   six seven eight nine ten',
      '│',
      '│ │ deeper',
      '│',
      '│ ┌───┬───┐',
      '│ │ a │ b │',
      '│ ├───┼───┤',
      '│ │ 1 │ 2 │',
      '│ └───┴───┘',
      '│',
      '│ ┌─ ts ─────────────────────┐',
      '│ │ x                        │',
      '│ └──────────────────────────┘',
    ]);
  });
});

describe('tables', () => {
  const wide = `| Name | What it does |\n|:--|--:|\n| a | ${LONG} |`;

  it('cuts only the wide column down and honours alignment', () => {
    expect(lines(wide, 34)).toEqual([
      '┌──────┬─────────────────────────┐',
      '│ Name │            What it does │',
      '├──────┼─────────────────────────┤',
      '│ a    │ one two three four five │',
      '│      │    six seven eight nine │',
      '│      │                     ten │',
      '└──────┴─────────────────────────┘',
    ]);
  });

  it('lists the cells by name when the columns would not hold a word', () => {
    expect(lines('| Name | Kind | Size |\n|---|---|---|\n| a.ts | file | 12 |\n| lib | folder | 3 |', 24)).toEqual([
      'Name: a.ts', 'Kind: file', 'Size: 12', '', 'Name: lib', 'Kind: folder', 'Size: 3',
    ]);
  });

  it.each([20, 30, 44, 100])('never draws past %i columns', width => {
    const content = `${wide}\n\n| a | b | c | d | e |\n|---|---|---|---|---|\n| ${LONG} | 界界界 | ✅ yes | \`code\` | x |\n\n1. ${LONG}\n   > ${LONG}\n\n---\n`;
    for (const line of lines(content, width)) expect(visibleLength(line)).toBeLessThanOrEqual(width);
  });
});

describe('copied text', () => {
  it('leaves the borders of a table behind and keeps its columns', () => {
    expect(copy('| Name | Size |\n|---|---|\n| a.ts | 12 |\n| lib/b.ts | 3 |')).toBe('Name      Size\na.ts      12\nlib/b.ts  3');
  });

  it('joins wrapped rows without bars or indentation', () => {
    expect(copy(`> ${LONG}\n\n- ${LONG}\n  - inner\n\n---\n\nend`, 24)).toBe(`${LONG}\n\n  • ${LONG}\n    • inner\n\n\nend`);
  });
});
