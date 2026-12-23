import React, { useEffect } from 'react';
import { Text } from 'ink';
import { ActivityStream } from '@services/ActivityStream.js';
import { confirmActivity } from '@services/confirmActivity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '../../components/__tests__/helpers/keys.js';
import { useNotices, type Notify } from '../notices.js';

describe('notices', () => {
  // React draws on macrotasks of its own, which stay real.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  async function open() {
    const stream = new ActivityStream();
    const child = new ActivityStream();
    const streams = [stream, child];
    let notify!: Notify;
    function Footer() {
      const current = useNotices(streams);
      useEffect(() => { notify = current.notify; });
      return <Text>{`[${current.notice?.text ?? ''}]`}</Text>;
    }
    const press = mount(<Footer/>);
    const pass = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    };
    await pass(50);
    return {
      stream, child, pass,
      notify: (...args: Parameters<Notify>) => notify(...args),
      shows: async (text: string) => { await pass(50); expect(press.frame().trim()).toBe(`[${text}]`); },
      press: async (key: string) => { const pressed = press(key); await pass(100); await pressed; },
    };
  }

  it('shows the newest for four seconds from when it came', async () => {
    const footer = await open();
    footer.notify('Saved');
    await footer.shows('Saved');
    await footer.pass(3000);
    footer.notify('Copied');
    await footer.shows('Copied');
    await footer.pass(3000);
    await footer.shows('Copied');
    await footer.pass(1000);
    await footer.shows('');
  });

  it('keeps a failure until a key is pressed', async () => {
    const footer = await open();
    footer.notify('Mode not changed', { failed: true });
    await footer.pass(60_000);
    await footer.shows('Mode not changed');
    await footer.press('x');
    await footer.shows('');
  });

  it('does not let a key close a notice that says something was done', async () => {
    const footer = await open();
    footer.notify('Saved');
    await footer.press('x');
    await footer.shows('Saved');
  });

  it('puts an error with line breaks on its one row', async () => {
    const footer = await open();
    footer.notify('Mode not changed:\n  read-only\tfile\n', { failed: true });
    await footer.shows('Mode not changed: read-only file');
  });

  it('listens to every stream', async () => {
    const footer = await open();
    confirmActivity(footer.child, 'Changed model');
    await footer.shows('Changed model');
  });

  it('shows what services confirm', async () => {
    const footer = await open();
    confirmActivity(footer.stream, 'Settings saved');
    await footer.shows('Settings saved');
  });
});
