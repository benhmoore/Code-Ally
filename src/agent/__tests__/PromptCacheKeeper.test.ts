import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptCacheKeeper } from '../PromptCacheKeeper.js';
import type { ModelClient, SendOptions } from '../../llm/ModelClient.js';
import type { Message } from '../../types/index.js';

const MIN = 60_000;
const TTL = 5 * MIN;
const DUE = TTL - 30_000; // 4m30s

const messages: Message[] = [{ id: 'u', role: 'user', content: 'hi' }];
const request = { functions: [], providerState: { kind: 'chat' } } as any;

function setup(options: { ttl?: number | undefined; minutes?: number } = {}) {
  const calls: Array<{ messages: readonly Message[]; options: SendOptions; at: number }> = [];
  let identity = 'claude-a';
  let release: (() => void) | undefined;
  let hold = false;
  const stream = { emit: vi.fn() };
  const client = {
    providerId: 'anthropic',
    endpoint: 'https://x',
    get modelName() { return identity; },
    get capabilities() { return 'ttl' in options && options.ttl === undefined ? {} : { promptCacheTtlMs: options.ttl ?? TTL }; },
    refreshPromptCache: vi.fn(async (m: readonly Message[], o: SendOptions) => {
      calls.push({ messages: m, options: o, at: Date.now() });
      if (hold) await new Promise<void>(resolve => { release = resolve; });
    }),
  } as unknown as ModelClient;
  let minutes = options.minutes ?? 30;
  const keeper = new PromptCacheKeeper({
    modelClient: () => client,
    keepAliveMinutes: () => minutes,
    activityStream: () => stream as any,
  });
  return {
    keeper, client, calls, stream,
    setIdentity: (value: string) => { identity = value; },
    setMinutes: (value: number) => { minutes = value; },
    holdRefresh: () => { hold = true; },
    finishRefresh: () => { hold = false; release?.(); },
    /** Mimic the agent: a request starts now and finishes `durationMs` later. */
    async realRequest(durationMs = 1000, outcome: 'ok' | 'interrupted' = 'ok') {
      const startedAt = Date.now();
      keeper.requestStarted(startedAt);
      await vi.advanceTimersByTimeAsync(durationMs);
      if (outcome === 'ok') keeper.arm(messages, request, startedAt);
      return startedAt;
    },
  };
}

describe('PromptCacheKeeper', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });

  it('refreshes at ttl minus margin from the request start, with the exact request and its own signal and stream', async () => {
    const t = setup();
    await t.realRequest(2000);
    await vi.advanceTimersByTimeAsync(DUE - 2000 - 1);
    expect(t.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.at).toBe(DUE);
    expect(t.calls[0]!.messages).toEqual(messages);
    expect(t.calls[0]!.options.providerState).toEqual({ kind: 'chat' });
    expect(t.calls[0]!.options.signal.aborted).toBe(false);
    expect(t.calls[0]!.options.activityStream).toBe(t.stream);
  });

  it('snapshots the request: later mutation of the caller objects does not leak in', async () => {
    const t = setup();
    const live: Message[] = [{ id: 'u', role: 'user', content: 'before' }];
    t.keeper.requestStarted(0);
    t.keeper.arm(live, { providerState: { kind: 'chat' } } as any, 0);
    live[0]!.content = 'after';
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.calls[0]!.messages[0]!.content).toBe('before');
  });

  it('repeats from each refresh start and stops when the window since the last real start ends', async () => {
    const t = setup({ minutes: 20 });
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(40 * MIN);
    // 4:30, 9:00, 13:30, 18:00 are inside 20 minutes; 22:30 is not.
    expect(t.calls.map(c => c.at)).toEqual([1, 2, 3, 4].map(n => n * DUE));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('measures the window from the last REAL request start, not from refreshes', async () => {
    const t = setup({ minutes: 10 });
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(DUE); // refresh at 4:30
    await t.realRequest(0); // real request at 4:30 restarts the window
    await vi.advanceTimersByTimeAsync(10 * MIN);
    // Refreshes at 4:30 (before) then 9:00 and 13:30 (within 10 min of 4:30); 18:00 is not.
    expect(t.calls.map(c => c.at)).toEqual([DUE, 2 * DUE, 3 * DUE]);
  });

  it('re-anchors on a real request and keeps refreshing the stored prefix while that request is still running', async () => {
    const t = setup();
    await t.realRequest(0); // armed at 0
    await vi.advanceTimersByTimeAsync(60_000);
    t.keeper.requestStarted(Date.now()); // second request starts at 1:00 and runs a long time
    await vi.advanceTimersByTimeAsync(DUE - 1);
    expect(t.calls).toHaveLength(0); // original due time passed, but the request read the prefix at 1:00
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    expect(t.calls).toHaveLength(1); // refreshed anyway at 1:00 + 4:30 although the request is still out
    expect(t.calls[0]!.at).toBe(60_000 + DUE);
  });

  it('keeps the previous snapshot armed when the next request is interrupted', async () => {
    const t = setup();
    await t.realRequest(0);
    await t.realRequest(1000, 'interrupted');
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.calls).toHaveLength(1);
  });

  it('does not refresh an entry that a long request outlived while it was being written', async () => {
    const t = setup();
    await t.realRequest(TTL + 1000);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(t.calls).toHaveLength(0);
  });

  it('does not re-bill an expired prefix after a suspended timer wakes up', async () => {
    const t = setup();
    await t.realRequest();
    vi.setSystemTime(TTL);
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.calls).toHaveLength(0);
  });

  it('stops on a cold refresh and re-arms on the next real request', async () => {
    const t = setup();
    vi.mocked(t.client.refreshPromptCache).mockResolvedValueOnce(false);
    await t.realRequest();
    await vi.advanceTimersByTimeAsync(3 * DUE);
    expect(t.client.refreshPromptCache).toHaveBeenCalledTimes(1);
    await t.realRequest();
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.client.refreshPromptCache).toHaveBeenCalledTimes(2);
  });

  it('disarm cancels the timer and aborts a refresh in flight', async () => {
    const t = setup();
    await t.realRequest(0);
    t.keeper.disarm();
    await vi.advanceTimersByTimeAsync(DUE * 2);
    expect(t.calls).toHaveLength(0);

    t.holdRefresh();
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.calls).toHaveLength(1);
    const { signal } = t.calls[0]!.options;
    t.keeper.disarm();
    expect(signal.aborted).toBe(true);
    t.finishRefresh();
    await vi.advanceTimersByTimeAsync(DUE * 2);
    expect(t.calls).toHaveLength(1);
  });

  it('close aborts the in-flight refresh and stops all timers for good', async () => {
    const t = setup();
    t.holdRefresh();
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(DUE);
    t.keeper.close();
    expect(t.calls[0]!.options.signal.aborted).toBe(true);
    t.finishRefresh();
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(t.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disarms instead of refreshing after a model, provider or endpoint switch', async () => {
    const t = setup();
    await t.realRequest(0);
    t.setIdentity('claude-b');
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(t.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('creates no timers when the client declares no TTL or the setting is 0', async () => {
    const noTtl = setup({ ttl: undefined });
    await noTtl.realRequest(0);
    const off = setup({ minutes: 0 });
    await off.realRequest(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(noTtl.calls).toHaveLength(0);
    expect(off.calls).toHaveLength(0);
  });

  it('honours the setting being switched off while armed', async () => {
    const t = setup();
    await t.realRequest(0);
    t.setMinutes(0);
    await vi.advanceTimersByTimeAsync(DUE);
    expect(t.calls).toHaveLength(0);
  });

  it('swallows a refresh that rejects and keeps the schedule', async () => {
    const t = setup();
    (t.client.refreshPromptCache as any).mockRejectedValueOnce(new Error('boom'));
    await t.realRequest(0);
    await vi.advanceTimersByTimeAsync(2 * DUE);
    expect(t.calls).toHaveLength(1);
    expect(t.client.refreshPromptCache).toHaveBeenCalledTimes(2);
  });

  it('unrefs its timer so a headless run can exit', async () => {
    const unref = vi.fn();
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms: any) => {
      const handle = real(fn, ms) as any;
      handle.unref = unref;
      return handle;
    }) as any);
    const t = setup();
    await t.realRequest(0);
    expect(unref).toHaveBeenCalled();
    spy.mockRestore();
  });
});
