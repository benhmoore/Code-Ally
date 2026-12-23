import React from 'react';
import { Text } from 'ink';
import { describe, expect, it } from 'vitest';
import { KEY, mount, Owner, settle } from '../../components/__tests__/helpers/keys.js';
import { UI_DELAYS } from '@config/constants.js';
import { useConversationKeys } from '../useConversationKeys.js';

function setup({ running = false, child = false, canRewind = true } = {}) {
  const calls: string[] = [];
  const note = (name: string) => () => { calls.push(name); };
  function Keys() {
    const armed = useConversationKeys({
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
