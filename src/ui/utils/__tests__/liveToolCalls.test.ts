import { describe, expect, it } from 'vitest';
import { fitToolsToBudget } from '../liveToolCalls.js';

describe('fitToolsToBudget', () => {
  const rows = (tool: { rows: number }) => tool.rows;

  it('keeps the newest tools that fit, in order', () => {
    const tools = [{ id: 'a', rows: 3 }, { id: 'b', rows: 1 }, { id: 'c', rows: 2 }];
    expect(fitToolsToBudget(tools, 3, rows).map((tool) => tool.id)).toEqual(['b', 'c']);
    expect(fitToolsToBudget(tools, 6, rows).map((tool) => tool.id)).toEqual(['a', 'b', 'c']);
  });

  it('always keeps the newest tool even when it alone exceeds the budget', () => {
    expect(fitToolsToBudget([{ id: 'a', rows: 1 }, { id: 'b', rows: 9 }], 2, rows).map((tool) => tool.id)).toEqual(['b']);
  });
});
