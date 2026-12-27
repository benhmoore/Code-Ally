import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ActivityEventType } from '../../types/index.js';
import { ActivityStream } from '../ActivityStream.js';
import { UsageHistory, sumUsage } from '../UsageHistory.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'ally-usage-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

function emit(stream: ActivityStream, date: string, model: string, costUsd?: number) {
  stream.emit({
    id: 'private-request-id', type: ActivityEventType.MODEL_USAGE, timestamp: new Date(date).getTime(),
    data: { model, provider: 'test', costUsd, inputTokens: 100, outputTokens: 5, cacheReadTokens: 50, cacheSavingsUsd: -0.1 },
  });
}

it('counts concurrent runs and delegates once, by local date and model', async () => {
  const first = new UsageHistory(home);
  const second = new UsageHistory(home);
  const a = new ActivityStream();
  const b = new ActivityStream();
  await Promise.all([first.start(a), second.start(b)]);
  emit(a, '2026-12-31T23:59:59', 'alpha', 1);
  emit(a.createScoped('worker'), '2027-01-01T00:00:00', 'beta', 2);
  emit(b, '2027-01-01T01:00:00', 'beta', 4);
  emit(b, '2027-01-01T02:00:00', 'local');
  await Promise.all([first.cleanup(), second.cleanup()]);
  emit(b, '2027-01-01T02:00:00', 'ignored', 20);
  const { rows, incomplete } = await new UsageHistory(home).read();
  expect(incomplete).toBe(false);
  expect(rows).toHaveLength(3);
  expect(rows).toContainEqual(expect.objectContaining({ day: '2027-01-01', model: 'beta', priced: 2, costUsd: 6, requests: 2 }));
  expect(rows).toContainEqual(expect.objectContaining({ model: 'local', priced: 0 }));
  expect(sumUsage(rows)).toMatchObject({ requests: 4, costUsd: 7, cacheSavingsUsd: -0.4, cacheReadTokens: 200 });
  expect(await readFile(join(home, 'usage', '2027-01.json'), 'utf8')).not.toContain('private-request-id');
});

it('imports saved usage across projects only once and skips copies retained by rewind', async () => {
  const saved = { updated_at: '2026-12-04T09:00:00', usage: { requests: 3, costUsd: 2 }, messages: ['secret'] };
  for (const project of ['a', 'b']) {
    const dir = join(home, 'projects', project, 'sessions');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'named.json'), JSON.stringify(saved));
    await writeFile(join(dir, 'copy.json'), JSON.stringify({ ...saved, metadata: { branchParent: 'named' } }));
    await writeFile(join(dir, 'broken.json'), '{');
  }
  for (let i = 0; i < 2; i++) {
    const history = new UsageHistory(home);
    await history.start(new ActivityStream());
    await history.cleanup();
    expect((await history.read()).rows).toMatchObject([{ day: '2026-12-04', model: null, requests: 6, costUsd: 4 }]);
  }
  expect(await readFile(join(home, 'usage', 'earlier.json'), 'utf8')).not.toContain('secret');
});

it('reports missing data without overwriting damaged records', async () => {
  const history = new UsageHistory(home);
  const stream = new ActivityStream();
  await history.start(stream);
  const damaged = join(home, 'usage', '2026-12.json');
  await writeFile(damaged, '{');
  emit(stream, '2026-12-10T10:00:00', 'alpha', 1);
  emit(stream, '2027-01-10T10:00:00', 'alpha', 3);
  expect(await history.read()).toMatchObject({ incomplete: true, rows: [{ costUsd: 3 }] });
  expect(await readFile(damaged, 'utf8')).toBe('{');
  await history.cleanup();
});

it('rolls up review outcomes and costs without counting another bill or retaining actions', async () => {
  const stream = new ActivityStream();
  const history = new UsageHistory(home);
  await history.start(stream);
  const reviews = stream.createScoped('permission-review');
  for (const date of ['2027-01-02', '2027-01-03']) {
    const at = date + 'T12:00:00';
    emit(reviews, at, 'reviewer', 0.25);
    reviews.emit({ id: 'private-review-id', type: ActivityEventType.PERMISSION_REVIEW, timestamp: new Date(at).getTime(),
      data: { model: 'reviewer', durationMs: 500, outcome: 'asked' } });
    emit(stream, at, 'reviewer', 1);
  }
  await history.cleanup();
  const { rows } = await new UsageHistory(home).read();
  expect(sumUsage(rows)).toMatchObject({
    requests: 4, costUsd: 2.5, reviews: { requests: 2, priced: 2, costUsd: 0.5, asked: 2, durationMs: 1000 },
  });
  expect(await readFile(join(home, 'usage', '2027-01.json'), 'utf8')).not.toContain('private-review-id');
});
