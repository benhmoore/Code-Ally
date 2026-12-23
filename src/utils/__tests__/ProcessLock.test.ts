import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileOwnership } from '../FileOwnership.js';
import { ProcessLock } from '../ProcessLock.js';

describe('ProcessLock', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ally-lock-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const pause = () => new Promise(resolve => setTimeout(resolve, 20));

  it('lets one holder of the file in at a time, and shares it within that one', async () => {
    const path = () => join(dir, '.lock');
    const [here, there] = [new ProcessLock(path), new ProcessLock(path)];
    const inside = { here: 0, there: 0 };
    let together = 0;
    const enter = (who: keyof typeof inside) => async () => {
      inside[who] += 1;
      together = Math.max(together, inside.here);
      expect(inside.here && inside.there).toBe(0);
      await pause();
      inside[who] -= 1;
    };
    await Promise.all([here.run(enter('here')), here.run(enter('here')), there.run(enter('there')), here.run(enter('here'))]);
    expect(together).toBeGreaterThan(1);
    await there.run(enter('there'));
  });

  it('gives the lock back after a failure', async () => {
    const lock = new ProcessLock(() => join(dir, '.lock'));
    await expect(lock.run(async () => { throw new Error('full'); })).rejects.toThrow('full');
    const next = await FileOwnership.acquire(join(dir, '.lock'));
    expect(next).toBeDefined();
    await next?.release();
  });

  it('goes on without a lock that cannot be had', async () => {
    expect(await new ProcessLock(() => join(dir, 'missing', '.lock')).run(async () => 'saved')).toBe('saved');
    const suspended = await FileOwnership.acquire(join(dir, '.lock'));
    expect(await new ProcessLock(() => join(dir, '.lock')).run(async () => 'saved')).toBe('saved');
    await suspended?.release();
  });
});
