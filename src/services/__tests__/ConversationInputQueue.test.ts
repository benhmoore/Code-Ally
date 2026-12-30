import { describe, expect, it, vi } from 'vitest';
import { ConversationInputQueue } from '../ConversationInputQueue.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('ConversationInputQueue', () => {
  it('waits for the complete turn boundary, preserves FIFO, and exposes removal', async () => {
    let busy = true;
    const queue = new ConversationInputQueue(() => busy);
    const execute = vi.fn(async (_text: string) => {});
    const one = queue.enqueue('one', execute);
    const two = queue.enqueue('two', execute);
    const three = queue.enqueue('three', execute);
    await tick();
    expect(execute).not.toHaveBeenCalled();
    const [, second] = queue.getSnapshot();
    expect(queue.remove(second!.id)?.text).toBe('two');
    expect(queue.getSnapshot().map(input => input.text)).toEqual(['one', 'three']);
    busy = false;
    queue.drain();
    await Promise.all([one, two, three]);
    expect(execute.mock.calls.map(call => call[0])).toEqual(['one', 'three']);
  });

  it('never overlaps asynchronous preparation and continues after failure', async () => {
    const queue = new ConversationInputQueue(() => false);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const order: string[] = [];
    const first = queue.enqueue('first', async () => { order.push('first'); await held; throw new Error('failed'); });
    const failure = expect(first).rejects.toThrow('failed');
    const next = queue.enqueue('next', async () => { order.push('next'); });
    await tick();
    expect(order).toEqual(['first']);
    release();
    await failure;
    await next;
    expect(order).toEqual(['first', 'next']);
  });

  it('discards what nobody can resume when it is interrupted, without touching another conversation', async () => {
    const queue = new ConversationInputQueue(() => false);
    const other = new ConversationInputQueue(() => true);
    const execute = vi.fn(async () => {});
    const first = queue.enqueue('first', execute);
    const second = queue.enqueue('second', execute);
    const independent = other.enqueue('other', execute);
    queue.interrupt();
    await Promise.all([first, second]);
    await tick();
    expect(execute).not.toHaveBeenCalled();
    expect(queue.getSnapshot()).toEqual([]);
    expect(other.getSnapshot()[0]).toMatchObject({ text: 'other' });
    other.close();
    await independent;
  });

  it('preserves undelivered text for recall after the owning conversation closes', async () => {
    const queue = new ConversationInputQueue(() => true);
    const completion = queue.enqueue('do not lose this', vi.fn());
    queue.close();
    await completion;
    const input = queue.getSnapshot()[0]!;
    expect(input).toMatchObject({ text: 'do not lose this', status: 'not_sent' });
    expect(queue.remove(input.id)?.text).toBe('do not lose this');
    await expect(queue.enqueue('too late', vi.fn())).rejects.toThrow('closed');
  });
});

it('retains a follow-up admitted at the boundary if delegation closes before execution', async () => {
  const queue = new ConversationInputQueue(() => false);
  const execute = vi.fn();
  const result = queue.enqueue('boundary message', execute);
  queue.close();
  await result;
  await tick();
  expect(execute).not.toHaveBeenCalled();
  expect(queue.getSnapshot()).toEqual([expect.objectContaining({ text: 'boundary message', status: 'not_sent' })]);
});

describe('an interrupt', () => {
  const pausable = { pausable: true };
  /** A queue with a turn in progress that ends when its signal says so. */
  function running() {
    const order: string[] = [];
    const queue = new ConversationInputQueue(() => false);
    const execute = async (text: string) => { order.push(text); };
    const turn = queue.enqueue('turn', async (text, signal) => {
      order.push(text);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    }, pausable);
    return { queue, order, turn, execute };
  }
  const shown = (queue: ConversationInputQueue) => queue.getSnapshot().map(({ text, status }) => [text, status]);

  it('stops the active item and keeps the rest until it is resumed, in order', async () => {
    const { queue, order, turn, execute } = running();
    const waiting = [queue.enqueue('one', execute, pausable), queue.enqueue('two', execute, pausable)];
    await tick();
    queue.interrupt();
    await turn;
    await tick();
    expect(order).toEqual(['turn']);
    expect(shown(queue)).toEqual([['one', 'paused'], ['two', 'paused']]);
    expect(queue.hasPending()).toBe(false);
    await queue.whenIdle();
    queue.resume();
    await Promise.all(waiting);
    expect(order).toEqual(['turn', 'one', 'two']);
    expect(shown(queue)).toEqual([]);
  });

  it.each(['edit', 'discard', 'cancel'] as const)('handles the only paused row on %s', async intent => {
    const { queue, order, turn, execute } = running();
    const old = queue.enqueue('original', execute, pausable);
    await tick();
    queue.interrupt();
    await turn;
    queue.remove(queue.getSnapshot()[0]!.id, intent === 'cancel' ? 'cancel' : 'edit');
    await old;
    if (intent === 'discard') queue.discardEdit();
    const replacement = queue.enqueue('replacement', execute, { ...pausable, joinPaused: true });
    if (intent === 'edit') {
      await tick();
      expect(shown(queue)).toEqual([['replacement', 'paused']]);
      expect(order).toEqual(['turn']);
      queue.resume();
    }
    await replacement;
    expect(order).toEqual(['turn', 'replacement']);
  });

  it('leaves what is paused unsent when the conversation ends there, to be taken back but never run', async () => {
    const { queue, order, turn, execute } = running();
    const one = queue.enqueue('one', execute, pausable);
    await tick();
    queue.interrupt();
    await turn;
    queue.leaveUnsent();
    await one;
    expect(shown(queue)).toEqual([['one', 'not_sent']]);
    // The queue lives on with an agent that is kept for later work.
    queue.resume();
    await queue.enqueue('more work', execute);
    queue.interrupt();
    await queue.whenIdle();
    expect(order).toEqual(['turn', 'more work']);
    expect(shown(queue)).toEqual([['one', 'not_sent']]);
    expect(queue.remove(queue.getSnapshot()[0]!.id)?.text).toBe('one');
  });

  it('lets the next message go first, and what was paused after it', async () => {
    const { queue, order, turn, execute } = running();
    const one = queue.enqueue('one', execute, pausable);
    await tick();
    queue.interrupt();
    await turn;
    await queue.enqueue('next', execute, pausable);
    await one;
    expect(order).toEqual(['turn', 'next', 'one']);
  });

  it('keeps the rest paused when the message after it is interrupted too, or is not from a person', async () => {
    const { queue, turn, execute } = running();
    void queue.enqueue('one', execute, pausable);
    await tick();
    queue.interrupt();
    await turn;
    await queue.enqueue('a report', execute, { internal: true });
    await tick();
    expect(shown(queue)).toEqual([['one', 'paused']]);
    const next = queue.enqueue('next', async (_text, signal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    }, pausable);
    await tick();
    queue.interrupt();
    await next;
    await tick();
    expect(shown(queue)).toEqual([['one', 'paused']]);
  });

  it('puts a message back that had not begun', async () => {
    const queue = new ConversationInputQueue(() => false);
    const execute = vi.fn(async () => {});
    const early = queue.enqueue('early', execute, pausable);
    queue.interrupt();
    await tick();
    expect(execute).not.toHaveBeenCalled();
    expect(shown(queue)).toEqual([['early', 'paused']]);
    queue.resume();
    await early;
    expect(execute).toHaveBeenCalledExactlyOnceWith('early', expect.any(AbortSignal));
  });

  it('leaves paused messages open to removal', async () => {
    const { queue, turn, execute } = running();
    const one = queue.enqueue('one', execute, pausable);
    void queue.enqueue('two', execute, pausable);
    await tick();
    queue.interrupt();
    await turn;
    const [first] = queue.getSnapshot();
    expect(queue.remove(first!.id)?.text).toBe('one');
    await one;
    expect(shown(queue)).toEqual([['two', 'paused']]);
  });
});

describe('work beside a turn', () => {
  it('starts at once, and what is queued waits for it', async () => {
    let busy = true;
    const queue = new ConversationInputQueue(() => busy);
    const order: string[] = [];
    let finish!: () => void;
    const command = queue.runBeside(async () => {
      order.push('command');
      await new Promise<void>(resolve => { finish = resolve; });
    });
    const next = queue.enqueue('next', async text => { order.push(text); });
    expect(order).toEqual(['command']);
    expect(queue.isExecuting()).toBe(true);
    busy = false;
    queue.drain();
    await tick();
    expect(order).toEqual(['command']);
    finish();
    await Promise.all([command, next]);
    expect(order).toEqual(['command', 'next']);
  });

  it('is stopped by an interrupt and by closing', async () => {
    for (const stop of ['interrupt', 'close'] as const) {
      const queue = new ConversationInputQueue(() => false);
      const signals: AbortSignal[] = [];
      const work = queue.runBeside(signal => {
        signals.push(signal);
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      });
      queue[stop]();
      await work;
      expect(signals[0]!.aborted).toBe(true);
    }
  });

  it('reports a failure and frees the conversation', async () => {
    const queue = new ConversationInputQueue(() => false);
    await expect(queue.runBeside(async () => { throw new Error('failed'); })).rejects.toThrow('failed');
    expect(queue.isExecuting()).toBe(false);
    queue.close();
    await expect(queue.runBeside(vi.fn())).rejects.toThrow('closed');
  });

  it('waits while the conversation is being rebound', async () => {
    const queue = new ConversationInputQueue(() => false);
    const release = queue.holdWhileIdle();
    const execute = vi.fn(async () => {});
    const work = queue.runBeside(execute);
    await tick();
    expect(execute).not.toHaveBeenCalled();
    release();
    await work;
    expect(execute).toHaveBeenCalledOnce();
  });
});

it.each(['interrupt', 'close'] as const)('honors %s from a subscriber as an entry leaves the queue', async stop => {
  const queue = new ConversationInputQueue(() => false);
  const execute = vi.fn(async () => {});
  const unsubscribe = queue.subscribe(() => {
    if (!queue.isExecuting()) return;
    unsubscribe();
    queue[stop]();
  });
  const done = queue.enqueue('waiting', execute, { pausable: true });
  await queue.whenIdle();
  expect(execute).not.toHaveBeenCalled();
  const [entry] = queue.getSnapshot();
  expect(entry).toMatchObject({ text: 'waiting', status: stop === 'close' ? 'not_sent' : 'paused' });
  queue.remove(entry!.id);
  await done;
});
