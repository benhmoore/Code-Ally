import React from 'react';
import { expect, it, vi } from 'vitest';
import { ZERO_USAGE } from '@services/SessionUsage.js';
import { localDay } from '@services/UsageHistory.js';
import { KEY, mountSurface } from '../../components/__tests__/helpers/keys.js';
import { contextOf } from '../../surfaces/__tests__/context.js';
import { usagePage } from '../../surfaces/usage.js';
import { PageView } from '../PageView.js';

it('switches periods directly, scrolls with the tabs in view and closes in one step', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => {
    const day = new Date();
    day.setDate(day.getDate() - i);
    return {
      ...ZERO_USAGE, day: localDay(day), requests: 1, model: 'Example',
      priced: 1, costUsd: 1, cacheSavingsUsd: -0.1,
    };
  });
  const source = usagePage(contextOf({
    usage_history: { read: async () => ({ rows }) },
    session_manager: { createsSessions: true, usage: { getSnapshot: () => ZERO_USAGE } },
  }), 'month');
  const close = vi.fn();
  const press = mountSurface(
    <PageView sources={[source]} close={close} notify={vi.fn()} open={vi.fn()} report={vi.fn()}/>,
    { columns: 51, rows: 22 },
  );
  await vi.waitFor(() => expect(press.frame()).toContain('[30d]'));
  expect(press.frame()).toContain('Cache added $2.50');
  await press(KEY.down);
  expect(press.frame()).toContain('2–');
  await press(KEY.pageDown);
  expect(press.frame()).toContain('[30d]');
  await press(KEY.left);
  expect(press.frame()).toContain('$7.00');
  await press(KEY.tab, KEY.right, KEY.right);
  expect(press.frame()).toContain('[Overview]');
  expect(press.frame()).toContain('Requests over 30 days');
  await press(KEY.right);
  expect(press.frame()).toContain('No model requests');
  await press(KEY.shiftTab, KEY.left);
  expect(press.frame()).toContain('[All]');
  await press(KEY.escape);
  expect(close).toHaveBeenCalledOnce();
});

it('shows the reviewer share of spend and separates shadow, failed and canceled reviews', async () => {
  const source = usagePage(contextOf({
    usage_history: { read: async () => ({ rows: [] }) },
    session_manager: { createsSessions: true, usage: { getSnapshot: () => ({
      ...ZERO_USAGE, requests: 12, costUsd: 2,
      reviews: { allowed: 3, asked: 1, failed: 1, canceled: 1, shadowAllow: 2, shadowAsk: 2,
        durationMs: 12000, requests: 8, priced: 7, costUsd: 0.25 },
    }) } },
  }), 'session');
  const press = mountSurface(
    <PageView sources={[source]} close={vi.fn()} notify={vi.fn()} open={vi.fn()} report={vi.fn()}/>,
    { columns: 80, rows: 26 },
  );
  await vi.waitFor(() => expect(press.frame()).toContain('Approval reviews'));
  for (const detail of ['$2.00', '75% auto-approved', '2 would allow', '1 failed', '1 canceled',
    '10 reviews', '1.2s avg', '$0.25 included', '7 of 8 priced']) expect(press.frame()).toContain(detail);
});
