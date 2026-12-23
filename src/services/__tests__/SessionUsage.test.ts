import { describe, it, expect, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ActivityStream } from '../ActivityStream.js';
import { SessionManager } from '../SessionManager.js';
import { SessionUsageLedger, ZERO_USAGE, formatSessionCost, normalizeUsage } from '../SessionUsage.js';
import { ActivityEventType } from '../../types/index.js';

const usage = (extra: Record<string, unknown> = {}) => ({
  provider: 'anthropic', model: 'm', inputTokens: 100, outputTokens: 10, ...extra,
});
const emit = (stream: ActivityStream, id: string, data: Record<string, unknown>) =>
  stream.emit({ id, type: ActivityEventType.MODEL_USAGE, timestamp: Date.now(), data } as any);

describe('formatSessionCost', () => {
  const totals = (costUsd: number, cacheSavingsUsd = 0) => ({ ...ZERO_USAGE, requests: 1, costUsd, cacheSavingsUsd });
  it('is hidden when no cost was recorded', () => {
    expect(formatSessionCost(ZERO_USAGE)).toBeNull();
    expect(formatSessionCost({ ...ZERO_USAGE, requests: 3, inputTokens: 500 })).toBeNull();
  });
  it('formats sub-cent and normal amounts', () => {
    expect(formatSessionCost(totals(0.004))).toBe('<$0.01');
    expect(formatSessionCost(totals(0.01))).toBe('$0.01');
    expect(formatSessionCost(totals(3.171))).toBe('$3.17');
  });
  it('appends cache savings only when meaningful', () => {
    expect(formatSessionCost(totals(3.17, 8.4))).toBe('$3.17 (cache saved $8.40)');
    expect(formatSessionCost(totals(3.17, 0.003))).toBe('$3.17');
  });
});

describe('SessionUsageLedger', () => {
  it('accumulates tokens, tolerating events without cost', () => {
    const ledger = new SessionUsageLedger();
    ledger.record(usage({ costUsd: 0.5, cacheSavingsUsd: 1, cacheReadTokens: 40, cacheWriteTokens: 5 }));
    ledger.record(usage());
    expect(ledger.getSnapshot()).toEqual({
      requests: 2, inputTokens: 200, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 5,
      costUsd: 0.5, cacheSavingsUsd: 1, cacheRefreshCostUsd: 0,
    });
    const local = new SessionUsageLedger();
    local.record(usage());
    expect(formatSessionCost(local.getSnapshot())).toBeNull();
  });

  it('persists net overhead and tracks idle costs separately without adding them twice', () => {
    const ledger = new SessionUsageLedger();
    ledger.record(usage({ costUsd: 1, cacheSavingsUsd: -0.1 }));
    ledger.record(usage({ costUsd: 0.05, cacheRefreshCostUsd: 0.05, cacheSavingsUsd: -0.05 }));
    const restored = normalizeUsage(ledger.getSnapshot())!;
    expect(restored.cacheRefreshCostUsd).toBe(0.05);
    expect(formatSessionCost(restored)).toBe('$1.05 (cache added $0.15)');
  });

  it('keeps sessions separate and adopts pre-session spend on creation', () => {
    const ledger = new SessionUsageLedger();
    ledger.record(usage({ costUsd: 1 }));
    ledger.select('a', true);
    expect(ledger.getSnapshot().costUsd).toBe(1);
    ledger.select('b');
    expect(ledger.getSnapshot()).toBe(ZERO_USAGE);
    ledger.record(usage({ costUsd: 2 }));
    ledger.select('a');
    expect(ledger.getSnapshot().costUsd).toBe(1);
  });

  it('notifies subscribers with a new snapshot identity', () => {
    const ledger = new SessionUsageLedger();
    let calls = 0;
    ledger.subscribe(() => { calls++; });
    const before = ledger.getSnapshot();
    ledger.record(usage({ costUsd: 1 }));
    expect(calls).toBe(1);
    expect(ledger.getSnapshot()).not.toBe(before);
  });
});

describe('normalizeUsage', () => {
  it('treats absent or junk values as no usage', () => {
    expect(normalizeUsage(undefined)).toBeUndefined();
    expect(normalizeUsage('x')).toBeUndefined();
    expect(normalizeUsage({ costUsd: 'NaN', inputTokens: -4 })).toBeUndefined();
  });
  it('fills missing fields', () => {
    expect(normalizeUsage({ costUsd: 2 })).toEqual({ ...ZERO_USAGE, costUsd: 2 });
  });
});

describe('SessionManager usage', () => {
  let dir: string;
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const make = async () => {
    dir = join(tmpdir(), `usage-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(dir, { recursive: true });
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    return manager;
  };

  it('counts each request once across root and delegated streams', async () => {
    const manager = await make();
    const root = new ActivityStream();
    manager.trackUsage(root);
    const child = root.createScoped('agent-1');
    const grandchild = child.createScoped('agent-2');
    const seen: unknown[] = [];
    root.subscribe('*', event => seen.push(event.type));
    emit(root, 'a', usage({ costUsd: 1 }));
    emit(child, 'b', usage({ costUsd: 2 }));
    emit(grandchild, 'c', usage({ costUsd: 4 }));
    expect(manager.usage.getSnapshot()).toMatchObject({ requests: 3, costUsd: 7 });
    expect(seen).toHaveLength(1); // scoped streams really are isolated from root listeners
  });

  it('persists totals, restores them on resume, and starts new sessions at zero', async () => {
    const manager = await make();
    const stream = new ActivityStream();
    manager.trackUsage(stream);
    emit(stream, 'pre', usage({ costUsd: 0.25 })); // before any session exists
    const name = await manager.createSession();
    emit(stream.createScoped('d'), 'a', usage({ costUsd: 1.5, cacheSavingsUsd: 3, cacheReadTokens: 10 }));
    expect(manager.usage.getSnapshot().costUsd).toBeCloseTo(1.75);
    await manager.forceSave();

    const saved = (await manager.getSessionData(name)).usage;
    expect(saved).toMatchObject({ requests: 2, costUsd: 1.75, cacheSavingsUsd: 3, cacheReadTokens: 10 });

    // Fresh process: resume restores; a new session starts clean.
    const next = new SessionManager({ sessionsDir: dir });
    await next.initialize();
    next.setCurrentSession(name);
    expect(next.usage.getSnapshot()).toBe(ZERO_USAGE);
    next.restoreUsage(await next.readSessionUsage(name));
    expect(next.usage.getSnapshot()).toEqual(saved);
    const fresh = await next.createSession();
    expect(next.usage.getSnapshot()).toBe(ZERO_USAGE);
    next.setCurrentSession(name);
    expect(next.usage.getSnapshot()).toEqual(saved);
    expect(fresh).not.toBe(name);
  });

  it('survives replaceConversation (clear/rewind do not refund spend)', async () => {
    const manager = await make();
    const stream = new ActivityStream();
    manager.trackUsage(stream);
    const name = await manager.createSession();
    emit(stream, 'a', usage({ costUsd: 2 }));
    await manager.replaceConversation([], []);
    expect(manager.usage.getSnapshot().costUsd).toBe(2);
    expect((await manager.getSessionData(name)).usage?.costUsd).toBe(2);
  });

  it('loads a session in which nothing was billed', async () => {
    const manager = await make();
    const name = await manager.createSession();
    expect((await manager.getSessionData(name)).usage).toBeUndefined();
    expect(await manager.readSessionUsage(name)).toBeUndefined();
    manager.restoreUsage(undefined);
    expect(manager.usage.getSnapshot()).toBe(ZERO_USAGE);
  });
});
