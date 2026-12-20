/**
 * PromptCacheKeeper - keeps a provider's prompt cache warm while an agent is idle.
 *
 * Providers cache the request prefix for a fixed time measured from the start of
 * the request that wrote or last read it. A user who steps away, a long tool run
 * or a pending permission prompt lets the entry expire, and the next request
 * re-bills the whole context at the cache-write rate. When the client declares
 * `capabilities.promptCacheTtlMs`, the keeper replays the last request's prefix
 * through `refreshPromptCache` shortly before the entry would lapse.
 *
 * Timing model (all times in ms):
 * - `lastRealStart`: start of the latest real request; the window cap is measured from it.
 * - `anchor`: the latest moment the stored prefix was read, i.e. max(real request start,
 *   refresh start). The next refresh is due at `anchor + ttl - margin`.
 * - A refresh stops once its due time would fall more than `keepAliveMs` after
 *   `lastRealStart`.
 * - A real request that is still running when a refresh is due does not cancel it: the
 *   stored snapshot is the previous request's prefix, which that running request extends,
 *   so keeping it warm still saves the next request its largest part.
 *
 * Provider-agnostic: nothing here knows about Anthropic.
 */

import type { ModelClient, SendOptions } from '../llm/ModelClient.js';
import type { Message } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import { logger } from '../services/Logger.js';

/** Refresh this long before the entry lapses, covering prefill and clock slack. */
export const PROMPT_CACHE_REFRESH_MARGIN_MS = 30_000;

/** Request fields that define the cached prefix; abort and activity plumbing are the keeper's. */
export type PromptCacheRequestOptions = Omit<SendOptions, 'signal' | 'activityStream'>;

export interface PromptCacheKeeperHost {
  /** Current client; re-read each time because live connection changes replace it. */
  modelClient: () => ModelClient;
  /** Setting `prompt_cache_keepalive_minutes`, read live. */
  keepAliveMinutes: () => number;
  /** The agent's own stream, so the refresh's usage reaches the session ledger. */
  activityStream: () => ActivityStream | undefined;
}

interface Snapshot {
  messages: Message[];
  options: PromptCacheRequestOptions;
  identity: string;
}

export class PromptCacheKeeper {
  private snapshot?: Snapshot;
  private lastRealStart = 0;
  private anchor = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: AbortController;
  private closed = false;

  constructor(private readonly host: PromptCacheKeeperHost) {}

  /** Call at every real agent-loop model request start. */
  requestStarted(now = Date.now()): void {
    if (this.closed) return;
    this.lastRealStart = now;
    this.anchor = Math.max(this.anchor, now);
    // The request reads the stored prefix, restarting its timer; replan around it.
    if (this.snapshot) this.schedule();
  }

  /**
   * Call after a successful, uninterrupted foreground response. `messages` and
   * `options` must be exactly what was sent (including the providerState sent,
   * not the one returned); they are deep-copied here.
   */
  arm(messages: readonly Message[], options: PromptCacheRequestOptions, startedAt: number): void {
    if (this.closed || !this.ttlMs()) return;
    const client = this.host.modelClient();
    let snapshot: Snapshot;
    try {
      snapshot = { messages: structuredClone([...messages]), options: structuredClone(options), identity: identityOf(client) };
    } catch (error) {
      logger.debug('[CACHE_KEEPER] Could not snapshot request; keep-alive off for it:', error);
      return;
    }
    this.snapshot = snapshot;
    // The entry this request wrote began its life when the request started.
    this.lastRealStart = Math.max(this.lastRealStart, startedAt);
    this.anchor = startedAt;
    if (Date.now() >= startedAt + this.ttlMs()) {
      // A long request outlived the entry it wrote; refreshing would only re-bill the write.
      this.disarm();
      return;
    }
    this.schedule();
  }

  /** The next request's prefix will differ (compaction, replacement, rewind, model switch). */
  disarm(): void {
    this.snapshot = undefined;
    this.clearTimer();
    this.inFlight?.abort();
    this.inFlight = undefined;
  }

  /** Permanently stop, aborting any refresh in flight. */
  close(): void {
    this.closed = true;
    this.disarm();
  }

  private ttlMs(): number {
    if (!(this.host.keepAliveMinutes() > 0)) return 0;
    return this.host.modelClient().capabilities?.promptCacheTtlMs ?? 0;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.clearTimer();
    const ttl = this.ttlMs();
    if (!this.snapshot || !ttl) return;
    const due = this.anchor + Math.max(ttl - PROMPT_CACHE_REFRESH_MARGIN_MS, ttl / 2);
    if (due - this.lastRealStart > this.host.keepAliveMinutes() * 60_000) {
      this.disarm();
      return;
    }
    this.timer = setTimeout(() => void this.fire(), Math.max(0, due - Date.now()));
    // Never hold a headless `--once` process open.
    this.timer.unref?.();
  }

  private async fire(): Promise<void> {
    this.timer = undefined;
    const snapshot = this.snapshot;
    if (!snapshot || this.closed) return;
    const client = this.host.modelClient();
    if (!this.ttlMs() || identityOf(client) !== snapshot.identity) {
      this.disarm();
      return;
    }
    const startedAt = Date.now();
    // Timers can run late after laptop sleep or a change to the live setting.
    if (startedAt >= this.anchor + this.ttlMs() ||
        startedAt - this.lastRealStart > this.host.keepAliveMinutes() * 60_000) {
      this.disarm();
      return;
    }
    let refreshed: void | false = undefined;
    const controller = new AbortController();
    this.inFlight = controller;
    try {
      refreshed = await client.refreshPromptCache(snapshot.messages, {
        ...structuredClone(snapshot.options),
        signal: controller.signal,
        activityStream: this.host.activityStream(),
      });
    } catch (error) {
      // Clients already swallow failures; this guards the contract.
      if (!controller.signal.aborted) logger.debug('[CACHE_KEEPER] Refresh failed:', error);
    } finally {
      if (this.inFlight === controller) this.inFlight = undefined;
    }
    // Disarmed or re-armed with a newer snapshot while the refresh ran.
    if (this.snapshot !== snapshot || controller.signal.aborted) return;
    if (refreshed === false && this.anchor <= startedAt) {
      this.disarm();
      return;
    }
    this.anchor = Math.max(this.anchor, startedAt);
    this.schedule();
  }
}

function identityOf(client: ModelClient): string {
  return `${client.providerId}|${client.modelName}|${client.endpoint}`;
}
