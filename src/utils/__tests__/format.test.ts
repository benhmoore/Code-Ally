import { describe, expect, it } from 'vitest';
import { plural } from '../format.js';

describe('plural', () => {
  it('counts nouns, with their own plural where it is irregular', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(1234, 'token')).toBe('1,234 tokens');
    expect(plural(2, 'match', 'matches')).toBe('2 matches');
  });
});
