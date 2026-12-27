import React, { useSyncExternalStore } from 'react';
import { ConversationInputQueue } from '@services/ConversationInputQueue.js';
import { Text } from 'ink';
import { describe, expect, it } from 'vitest';
import { KEY, mount, Owner, settle } from '../../components/__tests__/helpers/keys.js';
import { UI_DELAYS } from '@config/constants.js';
import { useConversationKeys } from '../useConversationKeys.js';

function setup({ running = false, child = false, canRewind = true } = {}) {
  const calls: string[] = [];
  const note = (name: string) => () => { calls.push(name); };
  function Keys() {
    const { rewindArmed: armed } = useConversationKeys({
      pending: [{ id: '1', text: 'queued' }], cancel: note('cancel'),
      isRunning: () => running, interrupt: note('interrupt'), ...(canRewind && { rewind: note('rewind') }),
      background: note('background'), recall: note('recall'), ...(child && { leave: note('leave') }),
    });
    return <Text>{armed ? 'armed' : 'idle'}</Text>;
  }
  return { press: mount(<><Keys/><Owner scope="composer"/></>), calls };
}

describe('Escape', () => {
  it('interrupts what runs', async () => {
    const { press, calls } = setup({ running: true });
    await press(KEY.escape);
    expect(calls).toEqual(['interrupt']);
  });

  it('goes back from an agent and never stops it', async () => {
    for (const running of [true, false]) {
      const { press, calls } = setup({ child: true, running });
      await press(KEY.escape);
      expect(calls).toEqual(['leave']);
    }
  });

  it('rewinds when it is pressed twice, but not after another key or a while', async () => {
    const { press, calls } = setup();
    await press(KEY.escape);
    expect(press.frame()).toBe('armed');
    expect(calls).toEqual([]);
    await press(KEY.escape);
    expect(press.frame()).toBe('idle');
    expect(calls).toEqual(['rewind']);
    await press(KEY.escape, 'a', KEY.escape);
    expect(calls).toEqual(['rewind']);
    await settle(UI_DELAYS.PRESS_AGAIN);
    expect(press.frame()).toBe('idle');
    await press(KEY.escape);
    expect(calls).toEqual(['rewind']);
  });

  it('promises nothing when there is nothing to go back to', async () => {
    const { press, calls } = setup({ canRewind: false });
    await press(KEY.escape);
    expect(press.frame()).toBe('idle');
    await press(KEY.escape);
    expect(calls).toEqual([]);
  });
});

it('moves commands to the background and takes queued messages back', async () => {
  const { press, calls } = setup();
  await press('\x02', '\x1b[1;3A');
  expect(calls).toEqual(['background', 'recall']);
});

function queuedTurn() {
  let busy = true;
  const queue = new ConversationInputQueue(() => busy);
  const log: string[] = [];
  const completed = [1, 2, 3].map(number => queue.enqueue('same', async () => { log.push(`sent ${number}`); }));
  function Keys() {
    const pending = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
    const { selected } = useConversationKeys({
      isRunning: () => busy, interrupt: () => log.push('interrupted'), background: () => {},
      pending, cancel: id => queue.remove(id), recall: id => log.push(`edit ${queue.remove(id)?.text}`),
    });
    return <Text>{pending.findIndex(input => input === selected)}</Text>;
  }
  return {
    press: mount(<Keys/>), queue, log,
    finish: async () => { busy = false; queue.drain(); await Promise.all(completed); },
  };
}

it('cancels only the selected duplicate and leaves the turn running', async () => {
  const { press, log, finish } = queuedTurn();
  await press(KEY.up, KEY.up);
  expect(press.frame()).toBe('1');
  await press(KEY.ctrlC);
  expect(press.frame()).toBe('-1');
  expect(log).toEqual([]);
  await finish();
  expect(log).toEqual(['sent 1', 'sent 3']);
});

it('leaves the queue intact on Escape, Down past the newest, or typing', async () => {
  const { press, log, finish } = queuedTurn();
  for (const key of [KEY.escape, KEY.down, 'a']) {
    await press(KEY.up, key);
    expect(press.frame()).toBe('-1');
  }
  await finish();
  expect(log).toEqual(['sent 1', 'sent 2', 'sent 3']);
});

it('tracks the selected message as earlier entries leave and takes it back on Enter', async () => {
  const { press, queue, log, finish } = queuedTurn();
  await press(KEY.up, KEY.up);
  queue.remove(queue.getSnapshot()[0]!.id);
  await press();
  expect(press.frame()).toBe('0');
  await press(KEY.enter);
  await finish();
  expect(log).toEqual(['edit same', 'sent 3']);
});
