import React from 'react';
import { Text } from 'ink';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount } from '../../components/__tests__/helpers/keys.js';
import { useSecondsLeft } from '../useSecondsLeft.js';

beforeEach(() => { vi.useFakeTimers({ now: 10_000 }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const Left = ({ until }: { until: number }) => <Text>{useSecondsLeft(until)} s</Text>;

it('never waits for a moment that has passed, however late it is drawn', () => {
  const wait = vi.spyOn(globalThis, 'setTimeout');
  // Each look at the clock is later than the last, as on a machine that is busy.
  vi.spyOn(Date, 'now').mockReturnValueOnce(10_000).mockReturnValue(11_500);
  mount(<Left until={12_000}/>);
  expect(wait.mock.calls.length).toBeGreaterThan(0);
  for (const [, ms] of wait.mock.calls) expect(ms ?? 0).toBeGreaterThanOrEqual(0);
});
