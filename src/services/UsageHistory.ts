/** Daily totals across projects. No prompts, paths, session IDs or request bodies. */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ALLY_HOME } from '../config/paths.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { isObject, JsonFile } from '../utils/jsonFile.js';
import { ProcessLock } from '../utils/ProcessLock.js';
import type { ActivityStream } from './ActivityStream.js';
import { logger } from './Logger.js';
import { addUsage, normalizeUsage, sumReviews, trackModelUsage, ZERO_USAGE, type SessionUsageTotals } from './SessionUsage.js';

export interface UsageBucket extends SessionUsageTotals {
  day: string;
  /** Older sessions only have a grand total, with no model or pricing coverage. */
  model: string | null;
  priced: number;
}

export function localDay(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function sumUsage(rows: readonly SessionUsageTotals[]): SessionUsageTotals {
  const sum = { ...ZERO_USAGE };
  for (const row of rows) {
    for (const key of Object.keys(ZERO_USAGE) as Exclude<keyof SessionUsageTotals, 'reviews'>[]) sum[key] += row[key];
    if (row.reviews) sum.reviews = sumReviews(sum.reviews, row.reviews);
  }
  return sum;
}

function parseBuckets(raw: unknown): UsageBucket[] {
  if (!Array.isArray(raw)) throw new Error('Expected daily usage records');
  return raw.map(item => {
    const totals = normalizeUsage(item);
    if (!isObject(item) || !totals || typeof item.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.day)
      || (item.model !== null && typeof item.model !== 'string') || typeof item.priced !== 'number'
      || !Number.isSafeInteger(item.priced) || item.priced < 0 || item.priced > totals.requests)
      throw new Error('Invalid usage record');
    return { ...totals, day: item.day, model: item.model, priced: item.priced };
  });
}

async function entries(dir: string) {
  try { return await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Snapshot existing totals once, before the first tracked request. Rewinds
 * copy the original session's bill into a branch, so skip those copies. */
async function earlierUsage(home: string): Promise<UsageBucket[]> {
  const days = new Map<string, UsageBucket>();
  const projects = join(home, 'projects');
  for (const project of await entries(projects)) {
    if (!project.isDirectory()) continue;
    const sessions = join(projects, project.name, 'sessions');
    for (const file of await entries(sessions)) {
      if (!file.isFile() || !file.name.endsWith('.json') || file.name === 'history.json') continue;
      try {
        const session = JSON.parse(await fs.readFile(join(sessions, file.name), 'utf8'));
        const totals = normalizeUsage(session?.usage);
        const updated = new Date(session?.updated_at);
        if (!totals || session.metadata?.branchParent || !Number.isFinite(updated.getTime())) continue;
        const day = localDay(updated);
        days.set(day, { day, model: null, priced: 0, ...sumUsage([days.get(day) ?? ZERO_USAGE, totals]) });
      } catch {
        logger.debug('[USAGE] Skipped an unreadable session during import');
      }
    }
  }
  return [...days.values()];
}

export class UsageHistory {
  private readonly dir: string;
  private readonly lock: ProcessLock;
  private pending = Promise.resolve();
  private stop?: () => void;
  private failed = false;

  constructor(private readonly home = ALLY_HOME) {
    this.dir = join(home, 'usage');
    this.lock = new ProcessLock(() => join(this.dir, '.lock'));
  }

  async start(stream: ActivityStream): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const earlier = join(this.dir, 'earlier.json');
      if (!(await fs.stat(earlier).catch(() => undefined))) {
        const rows = await earlierUsage(this.home);
        // Two simultaneous first launches can import, but only one can publish.
        await atomicWriteFile(earlier, JSON.stringify(rows), { overwrite: false }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
    } catch (error) {
      this.failure(error);
      return;
    }
    this.stop = trackModelUsage(stream, (data, time) => {
      const day = localDay(new Date(time));
      const model = data.model || ('provider' in data ? data.provider : 'reviewer');
      const priced = 'costUsd' in data && typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd >= 0;
      this.pending = this.pending.then(() => this.lock.run(async () => {
        const path = join(this.dir, day.slice(0, 7) + '.json');
        const rows = await new JsonFile(path, parseBuckets).read() ?? [];
        const previous = rows.find(row => row.day === day && row.model === model);
        const totals = addUsage(previous ?? ZERO_USAGE, data);
        if (previous) Object.assign(previous, totals, { priced: previous.priced + Number(priced) });
        else rows.push({ ...totals, day, model, priced: Number(priced) });
        await atomicWriteFile(path, JSON.stringify(rows));
      })).catch(error => this.failure(error));
    });
  }

  private failure(error: unknown): void {
    this.failed = true;
    logger.warn('[USAGE] Could not save usage history', error);
  }

  async read(): Promise<{ rows: UsageBucket[]; incomplete: boolean }> {
    await this.pending;
    const rows: UsageBucket[] = [];
    let incomplete = this.failed;
    for (const file of await entries(this.dir)) {
      if (!file.isFile() || !/^(earlier|\d{4}-\d{2})\.json$/.test(file.name)) continue;
      try {
        const saved = await new JsonFile(join(this.dir, file.name), parseBuckets).read();
        if (saved) rows.push(...saved);
      } catch { incomplete = true; }
    }
    return { rows, incomplete };
  }

  async cleanup(): Promise<void> {
    this.stop?.();
    await this.pending;
  }
}
