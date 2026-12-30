import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, Text, render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalInputStream } from '@utils/terminalInput.js';
import { MOUSE_TRACKING_DISABLE, MOUSE_TRACKING_ENABLE } from '@utils/terminal.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import type { MouseSupport } from '@shared/index.js';
import { PointerProvider, shouldTrackPointer } from '../PointerContext.js';
import { Clickable } from '../../components/Clickable.js';

class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 30;
  isTTY = true;
  write = (): boolean => true;
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding = (): this => this;
  setRawMode = (): this => this;
  ref = (): this => this;
  unref = (): this => this;
}

const mounted: Array<{ unmount: () => void }> = [];

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
});

/**
 * A three-line live region: a heading, then two clickable rows. With the
 * cursor reported on row 13, the region occupies rows 10-12.
 */
function mountRegion(tracking = true) {
  const source = new FakeStdin();
  const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
  const written: string[] = [];
  const write = (sequence: string) => {
    written.push(sequence);
  };
  const first = vi.fn();
  const second = vi.fn();

  // Handlers and settings are new on every render, as they are in the app.
  const view = (enabled = tracking, reversed = false) => (
    <PointerProvider input={input} tracking={enabled} write={sequence => write(sequence)} terminalRows={() => 30}>
      <Box flexDirection="column">
        <Text>Choose</Text>
        {(reversed ? [second, first] : [first, second]).map(handler => (
          <Clickable key={handler === first ? 'first' : 'second'} onPress={() => handler()}>
            <Text>{handler === first ? 'first' : 'second'} option</Text>
          </Clickable>
        ))}
      </Box>
    </PointerProvider>
  );
  const instance = render(view(),
    { stdout: new FakeStdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  mounted.push(instance);

  // The terminal only reports clicks once tracking is on, so a click waits
  // for the enable sequence, then answers the cursor query with row 13.
  const click = async (row: number, column: number) => {
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));
    const queries = written.filter(sequence => sequence === '\x1b[6n').length;
    source.emit('data', `\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`);
    await vi.waitFor(() => expect(written.filter(sequence => sequence === '\x1b[6n').length).toBe(queries + 1));
    source.emit('data', '\x1b[13;1R');
  };

  return { written, first, second, click, source, redraw: (enabled = tracking, reversed = false) => instance.rerender(view(enabled, reversed)) };
}

describe('PointerProvider', () => {
  it('reports the mouse by default, only in dialogs on request, and never when off', async () => {
    const source = new FakeStdin();
    const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
    const written: string[] = [];
    const write = (sequence: string) => {
      written.push(sequence);
    };
    const view = (open: boolean, mode: MouseSupport = 'off') => (
      <PointerProvider input={input} tracking={shouldTrackPointer(mode, open)} write={write}>
        <Text>{open ? 'Permission approval' : 'Conversation'}</Text>
      </PointerProvider>
    );
    const instance = render(view(false), {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    instance.rerender(view(true));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(shouldTrackPointer(DEFAULT_CONFIG.mouse_support, false)).toBe(true);
    expect(written).not.toContain(MOUSE_TRACKING_ENABLE);
    expect(shouldTrackPointer(undefined, true)).toBe(false);
    instance.rerender(view(true, 'dialogs'));
    await vi.waitFor(() => expect(written).toEqual([MOUSE_TRACKING_ENABLE]));
    instance.rerender(view(false, 'dialogs'));
    await vi.waitFor(() => expect(written.at(-1)).toBe(MOUSE_TRACKING_DISABLE));
    instance.rerender(view(true, 'dialogs'));
    await vi.waitFor(() => expect(written.filter(value => value === MOUSE_TRACKING_ENABLE)).toHaveLength(2));
    instance.unmount();
    expect(written.at(-1)).toBe(MOUSE_TRACKING_DISABLE);
  });

  it('turns tracking on while active and off again afterwards', async () => {
    const { written } = mountRegion();
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));
    process.emit('SIGCONT');
    expect(written).toEqual([MOUSE_TRACKING_ENABLE, MOUSE_TRACKING_ENABLE]);

    mounted.pop()!.unmount();
    expect(written.at(-1)).toBe(MOUSE_TRACKING_DISABLE);
  });

  it('activates the row under a click, resolved against the reported cursor', async () => {
    const { first, second, click } = mountRegion();

    await click(11, 3);
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    expect(second).not.toHaveBeenCalled();

    await click(12, 1);
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
  });

  it('counts a click that the app redraws in the middle of', async () => {
    const { first, written, source, redraw } = mountRegion();
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));

    source.emit('data', '\x1b[<0;3;11M');
    redraw();
    await new Promise(resolve => setTimeout(resolve, 20));
    source.emit('data', '\x1b[<0;3;11m');
    await vi.waitFor(() => expect(written).toContain('\x1b[6n'));
    source.emit('data', '\x1b[13;1R');

    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    // Tracking stayed on throughout.
    expect(written).not.toContain(MOUSE_TRACKING_DISABLE);
  });

  it.each(['tracking stops', 'rows reorder', 'rows reorder before release'] as const)('discards a click when %s', async change => {
    const { first, second, written, source, redraw } = mountRegion();
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));
    source.emit('data', '\x1b[<0;3;11M');
    if (change === 'rows reorder before release') {
      redraw(true, true);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    source.emit('data', '\x1b[<0;3;11m');
    await vi.waitFor(() => expect(written).toContain('\x1b[6n'));
    if (change !== 'rows reorder before release') {
      redraw(change !== 'tracking stops', change === 'rows reorder');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    source.emit('data', '\x1b[13;1R');
    await new Promise(resolve => setImmediate(resolve));
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it('ignores clicks outside every target and buttons other than the left one', async () => {
    const { first, second, click, source, written } = mountRegion();

    await click(10, 1);
    source.emit('data', '\x1b[<2;3;11M\x1b[<2;3;11m');
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(written.filter(sequence => sequence === '\x1b[6n')).toHaveLength(1);
  });

  it('never asks for the cursor when tracking is off', async () => {
    const { written, source } = mountRegion(false);
    source.emit('data', '\x1b[<0;3;11M\x1b[<0;3;11m');
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(written).not.toContain(MOUSE_TRACKING_ENABLE);
    expect(written).not.toContain('\x1b[6n');
  });

  it('leaves a drag that starts on a target to text selection', async () => {
    const { first, written, source } = mountRegion();
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));
    source.emit('data', '\x1b[<0;3;11M\x1b[<32;8;11M\x1b[<32;3;11M\x1b[<0;3;11m');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(written).not.toContain('\x1b[6n');
    expect(first).not.toHaveBeenCalled();
  });
});
