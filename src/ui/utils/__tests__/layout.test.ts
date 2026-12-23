import { describe, expect, it } from 'vitest';
import { liveRegionBudget, slideWindow } from '../layout.js';

it('caps live output without reserving rows', () => {
  expect([8, 24, 80].map(liveRegionBudget)).toEqual([3, 8, 12]);
});

describe('slideWindow', () => {
  const start = (from: number, selected: number, size = 5, count = 12) => slideWindow({ start: from, size, count, selected });

  it('stays put while the selection is in view', () => {
    expect([2, 3, 4, 5, 6].map(selected => start(2, selected))).toEqual([2, 2, 2, 2, 2]);
  });

  it('moves no further than the selection needs', () => {
    expect(start(2, 7)).toBe(3);
    expect(start(2, 1)).toBe(1);
  });

  it('stops at both ends', () => {
    expect(start(0, 0)).toBe(0);
    expect(start(0, 11)).toBe(7);
  });

  it('leaves no empty rows when the list gets shorter or the window taller', () => {
    expect(start(7, 11, 10)).toBe(2);
    expect(start(7, 3, 5, 4)).toBe(0);
    expect(start(0, 0, 5, 0)).toBe(0);
  });
});
