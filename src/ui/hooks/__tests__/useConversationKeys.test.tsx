import React from 'react';
import { describe, expect, it } from 'vitest';
import { KEY, mount, Owner, settle } from '../../components/__tests__/helpers/keys.js';
import { UI_DELAYS } from '@config/constants.js';
import { useConversationKeys } from '../useConversationKeys.js';

function setup({ running = false, child = false, finished = false, promptEmpty = true } = {}) {
  const calls: string[] = [];
  const note = (name: string) => () => { calls.push(name); };
  function Keys() {
    useConversationKeys({
      isRunning: () => running, finished, promptEmpty, interrupt: note('interrupt'), rewind: note('rewind'),
      background: note('background'), recall: note('recall'), ...(child && { leave: note('leave') }),
    });
    return null;
  }
  return { press: mount(<><Keys/><Owner scope="composer"/></>), calls };
}

describe('Escape', () => {
  it('interrupts what runs, also in the conversation of an agent', async () => {
    for (const child of [false, true]) {
      const { press, calls } = setup({ running: true, child });
      await press(KEY.escape);
      expect(calls).toEqual(['interrupt']);
    }
  });

  it('goes back from an agent, unless that would leave a draft behind', async () => {
    const empty = setup({ child: true });
    await empty.press(KEY.escape);
    expect(empty.calls).toEqual(['leave']);
    const draft = setup({ child: true, promptEmpty: false });
    await draft.press(KEY.escape);
    expect(draft.calls).toEqual([]);
    const finished = setup({ child: true, promptEmpty: false, finished: true });
    await finished.press(KEY.escape);
    expect(finished.calls).toEqual(['leave']);
  });

  it('rewinds when it is pressed twice, but not after a while', async () => {
    const { press, calls } = setup();
    await press(KEY.escape);
    expect(calls).toEqual([]);
    await press(KEY.escape);
    expect(calls).toEqual(['rewind']);
    await press(KEY.escape);
    await settle(UI_DELAYS.ESC_RESET + 50);
    await press(KEY.escape);
    expect(calls).toEqual(['rewind']);
  });
});

it('moves commands to the background and takes queued messages back', async () => {
  const { press, calls } = setup({ promptEmpty: false });
  await press('\x02', '\x1b[1;3A');
  expect(calls).toEqual(['background', 'recall']);
});
