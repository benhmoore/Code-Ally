import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { SchedulerInstaller } from '../SchedulerInstaller.js';

vi.mock('child_process', () => ({ execFile: vi.fn() }));

describe('the crontab', () => {
  const written: string[] = [];
  let list: { error?: Error; stdout?: string; stderr?: string };

  beforeEach(() => {
    written.length = 0;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.mocked(execFile).mockImplementation(((command: string, args: string[], ...rest: unknown[]) => {
      const done = rest.at(-1) as (error: Error | null, stdout?: string, stderr?: string) => void;
      if (command === 'crontab' && args[0] === '-l') queueMicrotask(() => done(list.error ?? null, list.stdout ?? '', list.stderr ?? ''));
      else if (command === 'crontab') return { stdin: { end: (text: string) => { written.push(text); queueMicrotask(() => done(null)); } } };
      // There is no systemctl.
      else queueMicrotask(() => done(new Error('not found'), '', ''));
      return undefined;
    }) as never);
  });
  afterEach(() => vi.restoreAllMocks());
  const installer = () => new SchedulerInstaller('/bin/node', '/ally.js');

  it('gets one line of ours beside what was there, which stays when that goes', async () => {
    list = { stdout: '0 5 * * * backup\n* * * * * old # code-ally-scheduler\n' };
    await installer().install();
    expect(written[0]).toMatch(/^0 5 \* \* \* backup\n\* \* \* \* \* '\/bin\/node' '\/ally\.js' 'scheduler' 'tick' .* # code-ally-scheduler\n$/);
    list = { stdout: written[0] };
    await installer().uninstall();
    expect(written[1]).toBe('0 5 * * * backup\n');
  });

  it('is started when there is none', async () => {
    list = { error: new Error('exit 1'), stderr: 'no crontab for ally' };
    await installer().install();
    expect(written).toHaveLength(1);
  });

  it('is not written over when it could not be read', async () => {
    list = { error: new Error('timed out'), stderr: '' };
    await expect(installer().install()).rejects.toThrow('left as it is: timed out');
    await expect(installer().uninstall()).rejects.toThrow('left as it is');
    expect(written).toEqual([]);
    expect(await installer().status()).toMatchObject({ installed: false });
  });
});
