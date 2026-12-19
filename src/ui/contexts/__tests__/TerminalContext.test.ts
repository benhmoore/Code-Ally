import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { subscribeViewportRedraw } from '../TerminalContext.js';

afterEach(() => { vi.useRealTimers(); });

it('coalesces resize bursts, repaints only the viewport and cancels pending writes on exit', () => {
  vi.useFakeTimers();
  const stdout = new PassThrough();
  const write = vi.fn();
  const stop = subscribeViewportRedraw(redraw => {
    stdout.on('resize', redraw);
    return () => { stdout.off('resize', redraw); };
  }, write);
  stdout.emit('resize');
  stdout.emit('resize');
  vi.advanceTimersByTime(60);
  expect(write.mock.calls).toEqual([['\x1b[H\x1b[J']]);
  stdout.emit('resize');
  stop();
  stdout.emit('resize');
  vi.runAllTimers();
  expect(write).toHaveBeenCalledTimes(1);
});
