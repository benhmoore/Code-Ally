import { describe, expect, it } from 'vitest';
import { createCopyMarks } from '../../contexts/CopyMarksContext.js';
import { findOccurrences, firstRowSpan, parseRendered } from '../textSelection.js';

describe('findOccurrences', () => {
  it('finds each occurrence in any case, with the cells it is drawn in', () => {
    const text = parseRendered('One fish\n  two FISH, fishfish');
    expect(findOccurrences(text, 'Fish')).toEqual([
      [{ row: 0, column: 4, text: 'fish' }],
      [{ row: 1, column: 6, text: 'FISH' }],
      [{ row: 1, column: 12, text: 'fish' }],
      [{ row: 1, column: 16, text: 'fish' }],
    ]);
    expect(findOccurrences(text, '')).toEqual([]);
  });

  it('counts wide characters as the cells they take', () => {
    expect(findOccurrences(parseRendered('世界 café'), 'café')).toEqual([[{ row: 0, column: 5, text: 'café' }]]);
  });

  it('follows a line over the rows it was wrapped into, past the gutter beside them', () => {
    const marks = createCopyMarks();
    const [first, second] = marks.rows(['a long', 'sentence'], 'a long sentence');
    const text = parseRendered(`${marks.decoration('> ')}${first}\n${marks.decoration('| ')}${second}`);
    expect(findOccurrences(text, 'long sent')).toEqual([[{ row: 0, column: 4, text: 'long' }, { row: 1, column: 2, text: 'sent' }]]);
    // Separate lines do not run into each other.
    expect(findOccurrences(parseRendered('a long\nsentence'), 'long sent')).toEqual([]);
  });
});

it('takes the first row with text to stand for an entry', () => {
  expect(firstRowSpan(parseRendered('\n  ✓ Read 3 files  '))).toEqual({ row: 1, column: 2, text: '✓ Read 3 files' });
  expect(firstRowSpan(parseRendered(''))).toBeUndefined();
});
