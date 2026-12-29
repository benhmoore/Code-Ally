import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { WatchTool } from '../WatchTool.js';

describe.skipIf(process.platform === 'win32')('WatchTool shell condition', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  async function isMet(command: string): Promise<boolean> {
    const createWatcher = vi.fn((_options: { check(signal: AbortSignal): Promise<boolean> }) => ({ id: 'watch-1' }));
    vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(((name: string) =>
      name === 'background_task_registry' ? { createWatcher } : undefined) as never);
    const result = await new WatchTool(new ActivityStream()).execute({ condition: 'shell', command });
    expect(result.success).toBe(true);
    return createWatcher.mock.calls[0]![0].check(new AbortController().signal);
  }

  it.each([
    ['seq 1 2000000 | grep -q 5', true],
    ['seq 1 2000000 | grep -Eq "^(5|6)$" 2>&1', true],
    ['! seq 1 2000000 | grep -q 5', false],
    ['! seq 1 10 | grep -q missing', true],
    ['seq 1 10 | grep -q missing', false],
    ['seq 1 2000000 | grep -q 5 && false', false],
    ['false | tail', false],
    ['false | tail -n "1 | grep x"', false],
    ['true', true],
  ])('%s is met: %s', async (command, met) => {
    expect(await isMet(command)).toBe(met);
  });
});
