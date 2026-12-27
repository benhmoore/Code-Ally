/**
 * SessionUsage - running token/cost totals for a session.
 *
 * Totals are a property of the persisted session, not of a conversation view:
 * money spent is not undone by /clear, rewind or compaction, and delegated
 * agents, compaction and background services bill against the same session.
 * SessionManager owns the {@link SessionUsageLedger}; transports only emit
 * MODEL_USAGE events.
 */

import type { ActivityStream } from './ActivityStream.js';
import { ActivityEventType, type ModelUsageActivityData, type PermissionReviewData } from '../types/index.js';

export const REVIEW_SCOPE = 'permission-review';

const EMPTY_REVIEWS = {
  allowed: 0, asked: 0, failed: 0, canceled: 0, shadowAllow: 0, shadowAsk: 0,
  durationMs: 0, requests: 0, priced: 0, costUsd: 0,
};
type Reviews = typeof EMPTY_REVIEWS;
type UsageRecord = (Partial<ModelUsageActivityData> & { reviewer?: boolean }) | PermissionReviewData;

/** Reviewer spend is already included in the normal request totals. */
export function sumReviews(a?: Reviews, b?: Reviews): Reviews | undefined {
  if (!a || !b) return a ?? b;
  const sum = { ...a };
  for (const key of Object.keys(sum) as (keyof Reviews)[]) sum[key] += b[key];
  return sum;
}

export interface SessionUsageTotals {
  reviews?: Reviews;
  /** Billed provider requests recorded. */
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum over requests whose transport reported a cost. */
  costUsd: number;
  cacheSavingsUsd: number;
  cacheRefreshCostUsd: number;
}

export const ZERO_USAGE: SessionUsageTotals = Object.freeze({
  requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  costUsd: 0, cacheSavingsUsd: 0, cacheRefreshCostUsd: 0,
});

const signedAmount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

const amount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** Add one billed request. Unreported fields count as zero. */
export function addUsage(totals: SessionUsageTotals, data: UsageRecord): SessionUsageTotals {
  if ('outcome' in data) {
    const reviews = { ...EMPTY_REVIEWS, ...totals.reviews };
    reviews[data.outcome]++;
    reviews.durationMs += amount(data.durationMs);
    return { ...totals, reviews };
  }
  let reviews = totals.reviews;
  if (data.reviewer) {
    reviews = { ...EMPTY_REVIEWS, ...reviews };
    reviews.requests++;
    if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd >= 0) {
      reviews.priced++;
      reviews.costUsd += data.costUsd;
    }
  }
  return {
    ...(reviews && { reviews }),
    requests: totals.requests + 1,
    inputTokens: totals.inputTokens + amount(data.inputTokens),
    outputTokens: totals.outputTokens + amount(data.outputTokens),
    cacheReadTokens: totals.cacheReadTokens + amount(data.cacheReadTokens),
    cacheWriteTokens: totals.cacheWriteTokens + amount(data.cacheWriteTokens),
    costUsd: totals.costUsd + amount(data.costUsd),
    cacheSavingsUsd: totals.cacheSavingsUsd + signedAmount(data.cacheSavingsUsd),
    cacheRefreshCostUsd: totals.cacheRefreshCostUsd + amount(data.cacheRefreshCostUsd),
  };
}

/** Read persisted totals defensively; undefined when there are none. */
export function normalizeUsage(value: unknown): SessionUsageTotals | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const totals: SessionUsageTotals = {
    requests: Math.floor(amount(raw.requests)),
    inputTokens: amount(raw.inputTokens),
    outputTokens: amount(raw.outputTokens),
    cacheReadTokens: amount(raw.cacheReadTokens),
    cacheWriteTokens: amount(raw.cacheWriteTokens),
    costUsd: amount(raw.costUsd),
    cacheSavingsUsd: signedAmount(raw.cacheSavingsUsd),
    cacheRefreshCostUsd: amount(raw.cacheRefreshCostUsd),
  };
  if (raw.reviews && typeof raw.reviews === 'object') {
    const reviews = { ...EMPTY_REVIEWS };
    for (const key of Object.keys(reviews) as (keyof Reviews)[])
      reviews[key] = amount((raw.reviews as Record<string, unknown>)[key]);
    totals.reviews = reviews;
  }
  if (totals.reviews) return totals;
  return Object.values(totals).some(v => v > 0) ? totals : undefined;
}

export function formatMoney(value: number): string {
  return value < 0.005 ? '<$0.01' : `$${value.toFixed(2)}`;
}

/** Status text such as `$3.17` or `$3.17 (cache saved $8.40)`; null when no cost was recorded. */
export function formatSessionCost(totals: SessionUsageTotals): string | null {
  if (!(totals.costUsd > 0)) return null;
  const cost = formatMoney(totals.costUsd);
  if (totals.cacheSavingsUsd <= -0.005) return cost + ' (cache added ' + formatMoney(-totals.cacheSavingsUsd) + ')';
  return totals.cacheSavingsUsd >= 0.005 ? `${cost} (cache saved ${formatMoney(totals.cacheSavingsUsd)})` : cost;
}

/**
 * Totals for every session touched by this process, plus a bucket for spend
 * before a session exists (sessions are created lazily on the first user
 * message). Keyed by name so switching away and back, or rolling back a failed
 * restore, keeps what was recorded. Snapshots are immutable and change identity
 * on every update, so the ledger plugs into useSyncExternalStore directly.
 */
export class SessionUsageLedger {
  private readonly bySession = new Map<string, SessionUsageTotals>();
  private unassigned: SessionUsageTotals = ZERO_USAGE;
  private current: string | null = null;
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): SessionUsageTotals => this.read(this.current);

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Totals for a named session (used when persisting a session that is no longer current). */
  get(sessionName: string): SessionUsageTotals {
    return this.read(sessionName);
  }

  /** Make `name` current. `adopt` claims spend recorded before the session existed. */
  select(name: string | null, adopt = false): void {
    if (name === this.current) return;
    if (adopt && name && this.current === null && (this.unassigned.requests > 0 || this.unassigned.reviews)) {
      this.bySession.set(name, this.unassigned);
      this.unassigned = ZERO_USAGE;
    }
    this.current = name;
    this.notify();
  }

  record(data: UsageRecord): void {
    this.write(this.current, addUsage(this.read(this.current), data));
  }

  /** Replace the current session's totals with what was persisted (undefined: none recorded). */
  restoreCurrent(totals: SessionUsageTotals | undefined): void {
    this.write(this.current, totals ?? ZERO_USAGE);
  }

  private read(name: string | null): SessionUsageTotals {
    return (name === null ? this.unassigned : this.bySession.get(name)) ?? ZERO_USAGE;
  }

  private write(name: string | null, totals: SessionUsageTotals): void {
    if (name === null) this.unassigned = totals;
    else this.bySession.set(name, totals);
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * Feed MODEL_USAGE from a stream tree into `record`. Observes the shared tree,
 * so a request is counted once whether its transport emitted on the root stream
 * or on a scoped (delegated agent) stream, which has separate listeners.
 */
export function trackModelUsage(stream: ActivityStream, record: (data: (ModelUsageActivityData & { reviewer?: boolean }) | PermissionReviewData, time: number) => void): () => void {
  return stream.observeTree(event => {
    if (event.type === ActivityEventType.MODEL_USAGE) {
      const data = event.data as ModelUsageActivityData;
      record(event.parentId === REVIEW_SCOPE ? { ...data, reviewer: true } : data, event.timestamp);
    } else if (event.type === ActivityEventType.PERMISSION_REVIEW) {
      record(event.data as PermissionReviewData, event.timestamp);
    }
  });
}
