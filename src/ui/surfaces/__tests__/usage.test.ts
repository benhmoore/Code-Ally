import { afterEach, expect, it, vi } from 'vitest';
import { commandSession } from '@agent/commands/__tests__/helpers/commandSession.js';
import { ZERO_USAGE } from '@services/SessionUsage.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { usagePage } from '../usage.js';
import { contextOf } from './context.js';

afterEach(() => vi.useRealTimers());

const record = (day: string, costUsd: number, model: string | null = 'test') => ({
  ...ZERO_USAGE, requests: 1, day, costUsd, model, priced: Number(costUsd > 0),
  inputTokens: 100, cacheReadTokens: 80, outputTokens: 10, cacheSavingsUsd: 0.25,
});
function context(rows: ReturnType<typeof record>[]) {
  return contextOf({
    usage_history: { read: async () => ({ rows }) },
    session_manager: { createsSessions: true, usage: { getSnapshot: () => record('2027-01-02', 17) } },
  });
}

it('opens the overview and the direct period commands from either conversation', async () => {
  const { run } = commandSession();
  expect(await run('/usage')).toEqual({ kind: 'open', surface: { kind: 'usage' } });
  for (const period of ['session', 'today', 'week', 'month', 'all']) {
    expect(await run('/usage ' + period, 'child')).toEqual({ kind: 'open', surface: { kind: 'usage', period } });
  }
});

it('includes today and precisely the previous 6 or 29 local dates without counting this session twice', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 2, 0, 1));
  const at = walk(usagePage(context([
    record('2027-01-02', 1), record('2027-01-01', 0, 'local'), record('2026-12-27', 2),
    record('2026-12-26', 4), record('2026-12-04', 8), record('2026-12-03', 16, null),
  ])));
  const page = await at.page();
  if (page.kind !== 'usage') throw new Error('Expected usage dashboard');
  expect(page.data.initial).toBe('overview');
  expect(page.data.ranges.map(({ total }) => [total.costUsd, total.requests])).toEqual([
    [17, 1], [1, 1], [3, 3], [15, 5], [31, 6],
  ]);
  expect(page.data.summary).toContain('2-day streak');
  const week = page.data.ranges.find(range => range.id === 'week')!;
  expect(week.note).toContain('2 of 3 requests');
  expect(week.total).toMatchObject({ inputTokens: 300, outputTokens: 30, cacheReadTokens: 240, cacheSavingsUsd: 0.75 });
  expect(week.series.map(row => row.label)).toEqual(['Jan 2', 'Jan 1', 'Dec 27']);
  expect(week.models.map(row => row.label)).toEqual(['test', 'local']);
});

it('keeps empty periods navigable from direct commands', async () => {
  const at = walk(usagePage(context([]), 'month'));
  expect(await at.page()).toMatchObject({ kind: 'usage', data: { initial: 'month' } });
});
