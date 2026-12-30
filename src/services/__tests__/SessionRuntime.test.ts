import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionRuntime } from '../SessionRuntime.js';
import { ConversationInputQueue } from '../ConversationInputQueue.js';
import { ConversationViewStore } from '../ConversationViewStore.js';
import { ActivityStream } from '../ActivityStream.js';
import type { Message } from '../../types/index.js';

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function setup() {
  let busy = false;
  let compacting = false;
  const messages: Message[] = [];
  const view = new ConversationViewStore(new ActivityStream(), () => messages, () => []);
  const input = new ConversationInputQueue(() => busy);
  const execute = vi.fn(async (text: string) => text);
  const resume = vi.fn((state: { messages: Message[] }) => {
    messages.splice(0, messages.length, ...state.messages);
    view.refresh(true);
  });
  const cancel = vi.fn();
  const close = vi.fn(async () => { input.close(); await input.whenIdle(); view.close(); });
  const steer = vi.fn(() => busy);
  const runtime = new SessionRuntime({ view, input, execute, resume, cancel, close,
    isProcessing: () => busy, isInterruptible: () => busy || compacting, steer });
  cleanup.push(() => { input.close(); runtime.dispose(); view.close(); });
  return { runtime, execute, input, resume, cancel, close, steer, setBusy: (value: boolean) => { busy = value; }, setCompacting: (value: boolean) => { compacting = value; } };
}

describe('SessionRuntime', () => {
  it('steers active work and holds explicit follow-ups through final publication', async () => {
    const { runtime, setBusy, input, execute } = setup();
    let release!: () => void;
    const publishing = new Promise<void>(resolve => { release = resolve; });
    const first = runtime.submit('first', { execute: async () => {
      setBusy(true);
      await tick();
      setBusy(false);
      await publishing;
      return 'published';
    } });
    await tick();
    expect(await runtime.submit('direction')).toEqual({ kind: 'steered' });
    const next = runtime.submit('next', { mode: 'follow_up' });
    await tick();
    expect(execute).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().pendingInputs[0]?.text).toBe('next');
    const idle = vi.fn();
    const waiting = runtime.whenIdle().then(idle);
    input.drain();
    await tick();
    expect(idle).not.toHaveBeenCalled();
    release();
    expect(await first).toEqual({ kind: 'completed', value: 'published' });
    expect(await next).toEqual({ kind: 'completed', value: 'next' });
    await waiting;
    expect(execute).toHaveBeenCalledExactlyOnceWith('next', undefined);
  });

  it('serializes internal deliveries without exposing them for recall or as unsent drafts', async () => {
    const { runtime, setBusy, input, execute, steer } = setup();
    setBusy(true);
    const delivery = runtime.submit('private report', { mode: 'internal' });
    expect(runtime.getSnapshot().pendingInputs).toEqual([]);
    expect(steer).not.toHaveBeenCalled();
    setBusy(false);
    expect(() => runtime.resume({ messages: [] })).toThrow(/queued work/);
    input.drain();
    await delivery;
    expect(execute).toHaveBeenCalledWith('private report', undefined);
    await runtime.whenIdle();
    setBusy(true);
    const hidden = runtime.submit('private report', { mode: 'internal' });
    const draft = runtime.submit('human draft', { mode: 'follow_up' });
    input.close();
    await Promise.all([hidden, draft]);
    expect(runtime.getSnapshot().pendingInputs.map(item => item.text)).toEqual(['human draft']);
  });

  it('queues image submissions behind active work without steering away their attachments', async () => {
    const { runtime, setBusy, input, execute, steer } = setup();
    setBusy(true);
    const images = ['image-one'];
    const submission = runtime.submit('describe attachment', { images });
    images[0] = 'caller mutation';
    await tick();
    expect(steer).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().pendingInputs).toHaveLength(1);
    setBusy(false);
    input.drain();
    expect(await submission).toEqual({ kind: 'completed', value: 'describe attachment' });
    expect(execute).toHaveBeenCalledExactlyOnceWith('describe attachment', ['image-one']);
  });

  it('keeps attachment-free submissions eligible for steering', async () => {
    const { runtime, setBusy, steer, execute } = setup();
    setBusy(true);
    expect(await runtime.submit('direction', { images: [] })).toEqual({ kind: 'steered' });
    expect(steer).toHaveBeenCalledExactlyOnceWith('direction');
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not execute attachment preparation canceled before admission', async () => {
    const { runtime, execute } = setup();
    const prepare = vi.fn(async () => 'prepared');
    const submission = runtime.submit('attachment', { images: ['image-one'], execute: prepare });
    runtime.cancel();
    expect(await submission).toEqual({ kind: 'not_sent' });
    await runtime.whenIdle();
    expect(prepare).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps what a person queued when they cancel, and sends it once they say so', async () => {
    const { runtime, setBusy, execute } = setup();
    setBusy(true);
    const kept = runtime.submit('kept', { mode: 'follow_up', pausable: true });
    const discarded = runtime.submit('discarded', { mode: 'follow_up' });
    runtime.cancel();
    expect(await discarded).toEqual({ kind: 'not_sent' });
    setBusy(false);
    await tick();
    expect(runtime.getSnapshot().pendingInputs).toEqual([expect.objectContaining({ text: 'kept', status: 'paused' })]);
    expect(execute).not.toHaveBeenCalled();
    runtime.resumePending();
    expect(await kept).toEqual({ kind: 'completed', value: 'kept' });
  });

  it('keeps paused prompts in their original conversation without blocking shutdown', async () => {
    const { runtime, setBusy, input, execute, resume } = setup();
    setBusy(true);
    const kept = runtime.submit('private draft', { mode: 'follow_up', pausable: true });
    runtime.cancel();
    setBusy(false);
    await runtime.whenIdle();
    const state = { messages: [] };
    expect(() => runtime.resume(state)).toThrow(/paused/);
    await expect(runtime.withIdleMutation(async replace => replace(state))).rejects.toThrow(/paused/);
    expect(resume).not.toHaveBeenCalled();
    const [draft] = runtime.getSnapshot().pendingInputs;
    expect(input.remove(draft!.id)?.text).toBe('private draft');
    await expect(kept).resolves.toEqual({ kind: 'not_sent' });
    await runtime.withIdleMutation(async replace => replace(state));
    await runtime.submit('new session');
    expect(execute).toHaveBeenCalledExactlyOnceWith('new session', undefined);
  });

  it('counts a command of the user as running, and cancels it', async () => {
    const { runtime } = setup();
    const command = runtime.runBeside(signal =>
      new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true })));
    expect(runtime.isRunning()).toBe(true);
    runtime.cancel();
    await command;
    expect(runtime.isRunning()).toBe(false);
  });

  it('cancels queued preparation without changing a neighboring session', async () => {
    const one = setup();
    const two = setup();
    two.setBusy(true);
    const other = two.runtime.submit('other', { mode: 'follow_up' });
    const first = one.runtime.submit('one');
    const second = one.runtime.submit('two');
    one.runtime.cancel();
    expect(await first).toEqual({ kind: 'not_sent' });
    expect(await second).toEqual({ kind: 'not_sent' });
    expect(one.execute).not.toHaveBeenCalled();
    expect(one.cancel).not.toHaveBeenCalled();
    expect(two.runtime.getSnapshot().pendingInputs).toHaveLength(1);
    two.runtime.cancel();
    expect(two.cancel).toHaveBeenCalledOnce();
    await other;
  });

  it('is cancelling from the cancel until the work has stopped, and only where it was cancelled', async () => {
    const one = setup();
    const two = setup();
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const turn = one.runtime.submit('one', { execute: () => stopped });
    await tick();
    const listener = vi.fn();
    one.runtime.subscribe(listener);
    one.runtime.cancel();
    expect(listener).toHaveBeenCalled();
    expect(one.runtime.getSnapshot().isCancelling).toBe(true);
    expect(two.runtime.getSnapshot().isCancelling).toBe(false);
    stop();
    await turn;
    await one.runtime.whenIdle();
    expect(one.runtime.getSnapshot().isCancelling).toBe(false);
    one.runtime.cancel();
    expect(one.runtime.getSnapshot().isCancelling).toBe(false);
  });

  it('does not carry a cancellation over to the submission after it', async () => {
    const { runtime } = setup();
    let stop!: () => void;
    let finish!: () => void;
    const first = runtime.submit('first', { execute: () => new Promise<void>(resolve => { stop = resolve; }) });
    await tick();
    runtime.cancel();
    const next = runtime.submit('next', { execute: () => new Promise<void>(resolve => { finish = resolve; }) });
    stop();
    await first;
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.getSnapshot().isCancelling).toBe(false);
    finish();
    await next;
  });

  it('cancels a compaction that runs between turns', () => {
    const { runtime, cancel, setCompacting } = setup();
    setCompacting(true);
    expect(runtime.isRunning()).toBe(true);
    runtime.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot().isCancelling).toBe(true);
    setCompacting(false);
    runtime.refresh();
    expect(runtime.getSnapshot().isCancelling).toBe(false);
  });

  it('restores isolated state, guards active work, and closes idempotently', async () => {
    const { runtime, resume, close, cancel, setBusy } = setup();
    const state = { messages: [{ role: 'user' as const, content: 'restored' }] };
    runtime.resume(state);
    state.messages[0]!.content = 'external mutation';
    expect(runtime.getSnapshot().messages[0]?.content).toBe('restored');
    expect(resume).toHaveBeenCalledOnce();
    setBusy(true);
    expect(() => runtime.resume(state)).toThrow('Wait for active');
    setBusy(false);
    const listener = vi.fn();
    runtime.subscribe(listener);
    await Promise.all([runtime.close(), runtime.close()]);
    const notificationsAtClose = listener.mock.calls.length;
    await expect(runtime.submit('late')).rejects.toThrow('Session is closed');
    expect(() => runtime.resume(state)).toThrow('Session is closed');
    setBusy(true);
    runtime.cancel();
    expect(cancel).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledTimes(notificationsAtClose);
  });
});

it('holds visible, cancellable input until a complete idle mutation finishes', async () => {
  const { runtime, execute, steer } = setup();
  let finish!: () => void;
  const paused = new Promise<void>(resolve => { finish = resolve; });
  let resumeOwned!: Parameters<Parameters<SessionRuntime['withIdleMutation']>[0]>[0];
  const mutation = runtime.withIdleMutation(async resume => {
    resumeOwned = resume;
    await paused;
    resume({ messages: [{ role: 'user', content: 'restored' }] });
  });
  const images = ['original-image'];
  const next = runtime.submit('next', { images });
  images[0] = 'caller mutation';
  await tick();
  expect(runtime.getSnapshot().pendingInputs[0]?.text).toBe('next');
  expect(execute).not.toHaveBeenCalled();
  expect(steer).not.toHaveBeenCalled();
  expect(() => runtime.resume({ messages: [] })).toThrow('Wait for active');
  await expect(runtime.withIdleMutation(async () => {})).rejects.toThrow('Wait for active');
  finish();
  await mutation;
  expect(runtime.getSnapshot().messages[0]?.content).toBe('restored');
  expect(await next).toEqual({ kind: 'completed', value: 'next' });
  expect(execute).toHaveBeenCalledWith('next', ['original-image']);
  expect(() => resumeOwned({ messages: [] })).toThrow('mutation has ended');
});

it('releases a failed mutation and lets cancellation discard its waiting submissions', async () => {
  const { runtime, execute } = setup();
  let fail!: (error: Error) => void;
  const paused = new Promise<void>((_resolve, reject) => { fail = reject; });
  const mutation = runtime.withIdleMutation(async () => paused);
  const rejection = expect(mutation).rejects.toThrow('restore failed');
  const next = runtime.submit('discard');
  runtime.cancel();
  expect(await next).toEqual({ kind: 'not_sent' });
  fail(new Error('restore failed'));
  await rejection;
  expect(execute).not.toHaveBeenCalled();
  expect(await runtime.submit('retry')).toEqual({ kind: 'completed', value: 'retry' });
});

it('drains an admitted mutation before teardown and rejects queued work at close', async () => {
  const { runtime, close, execute } = setup();
  let finish!: () => void;
  const paused = new Promise<void>(resolve => { finish = resolve; });
  const mutation = runtime.withIdleMutation(async resume => {
    await paused;
    resume({ messages: [{ role: 'user', content: 'consistent before close' }] });
  });
  const next = runtime.submit('discard on close');
  const closing = runtime.close();
  await tick();
  expect(close).not.toHaveBeenCalled();
  expect(await next).toEqual({ kind: 'not_sent' });
  finish();
  await Promise.all([mutation, closing]);
  expect(close).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});
