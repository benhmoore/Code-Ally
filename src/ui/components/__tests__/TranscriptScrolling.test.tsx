/** Scrolls a conversation through Ink's production writer and checks every painted frame. */
import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, Text } from 'ink';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminalInputStream } from '@utils/terminalInput.js';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { InputPrompt } from '../InputPrompt.js';
import { TranscriptViewport } from '../TranscriptViewport.js';
import { TerminalProvider } from '../../contexts/TerminalContext.js';
import { TerminalKeyboard, TerminalScreen, verticalShift } from './helpers/TerminalScreen.js';

class Source extends EventEmitter {
  isTTY = true;
  setEncoding = () => this;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
interface Entry { key: string; lines: string[] }

const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

const entry = (id: number, rows = 1 + (id * 7) % 11): Entry =>
  ({ key: `e${id}`, lines: Array.from({ length: rows }, (_, row) => `entry-${id}-row-${row}`) });
const history = Array.from({ length: 120 }, (_, id) => entry(id));
const up = '\x1b[<64;5;5M';
const down = '\x1b[<65;5;5M';

async function open(initial: Entry[] = history) {
  const input = new TerminalInputStream(new Source() as unknown as NodeJS.ReadStream);
  const source = (input as unknown as { source: Source }).source;
  const mounted = new Set<string>();
  let peak = 0;
  const Row = ({ value }: { value: Entry }) => {
    React.useEffect(() => {
      mounted.add(value.key);
      peak = Math.max(peak, mounted.size);
      return () => { mounted.delete(value.key); };
    }, [value.key]);
    return <>{value.lines.map(line => <Text key={line}>{line}</Text>)}</>;
  };
  const renderItem = (value: Entry) => <Row value={value}/>;
  const searchableText = (value: Entry) => value.lines.join('\n');
  const submitted: string[] = [];
  const view = (entries: Entry[], live = 0) => <TerminalProvider>
    <BottomAlignedLayout historyKey={0} mouseInput={input} footer={<Box flexDirection="column">
      <InputPrompt onSubmit={text => { submitted.push(text); }}/><Text>STATUS</Text>
    </Box>}>
      <TranscriptViewport entries={entries} width={76} renderItem={renderItem} searchableText={searchableText}>
        {Array.from({ length: live }, (_, row) => <Text key={row}>live-{row}</Text>)}
      </TranscriptViewport>
    </BottomAlignedLayout>
  </TerminalProvider>;
  const screen = new TerminalScreen(80, 24);
  const keyboard = new TerminalKeyboard();
  const app = render(view(initial), {
    stdin: keyboard as unknown as NodeJS.ReadStream, stdout: screen as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false, interactive: true, alternateScreen: true, incrementalRendering: true,
  });
  cleanups.push(() => app.unmount());
  await settle(250);
  const wheel = (sequence: string) => source.emit('data', sequence);
  const update = (entries: Entry[], live = 0) => app.rerender(view(entries, live));
  const first = () => screen.screen[0];
  const position = () => {
    const [, id, row] = /entry-(\d+)-row-(\d+)/.exec(first()!)!;
    return history.slice(0, Number(id)).reduce((sum, value) => sum + value.lines.length, 0) + Number(row);
  };
  return { screen, keyboard, wheel, update, first, position, submitted, mounted, peak: () => peak };
}

describe('transcript scrolling', () => {
  it('applies every wheel report in a burst and keeps the prompt in place on every frame', async () => {
    const view = await open();
    const start = view.position();
    const from = view.screen.frames.length;
    view.wheel(up.repeat(5));
    await settle();
    expect(view.position()).toBe(start - 15);
    // Further than the entries measured so far.
    view.wheel(up.repeat(60));
    await settle(300);
    expect(view.position()).toBe(start - 195);
    view.wheel(down.repeat(20));
    await settle(300);
    expect(view.position()).toBe(start - 135);
    const prompt = view.screen.screen.findIndex(line => line.includes('STATUS'));
    for (const frame of view.screen.frames.slice(from)) {
      expect(frame.findIndex(line => line.includes('STATUS'))).toBe(prompt);
      expect(frame[0]).toMatch(/entry-/);
    }
    expect(view.peak()).toBeLessThan(40);
  });

  it('moves straight to the new position without painting another part of the conversation', async () => {
    const view = await open();
    const from = view.screen.frames.length - 1;
    for (let step = 0; step < 6; step++) {
      view.wheel(up);
      await settle(60);
    }
    const frames = view.screen.frames.slice(from);
    const shifts = frames.slice(1).map((frame, index) => verticalShift(frames[index]!, frame));
    expect(shifts.every(shift => shift === 3)).toBe(true);
    expect(shifts).toHaveLength(6);
  });

  it('stops at the first row and returns to the live view at the end', async () => {
    const view = await open();
    const latest = [...view.screen.screen];
    for (let step = 0; step < 12; step++) {
      view.wheel(up.repeat(60));
      await settle(60);
    }
    expect(view.first()).toContain('entry-0-row-0');
    for (let step = 0; step < 12; step++) {
      view.wheel(down.repeat(60));
      await settle(60);
    }
    expect(view.screen.screen).toEqual(latest);
  });

  it('keeps running tools in view just above the end', async () => {
    const view = await open();
    view.update(history, 6);
    await settle();
    view.wheel(up);
    await settle();
    expect(view.screen.screen.join('\n')).toContain('live-0');
    expect(view.screen.screen.join('\n')).toContain('pgup/pgdn');
  });

  it('holds its place while drafting, says when there is new activity, and returns on send', async () => {
    const view = await open();
    view.wheel(up.repeat(4));
    await settle();
    const reading = view.first();
    view.keyboard.write('about this');
    await settle();
    expect(view.first()).toBe(reading);
    expect(view.screen.screen.join('\n')).toContain('about this');
    expect(view.screen.screen.join('\n')).not.toContain('New activity below');
    view.update([...history, entry(120)]);
    await settle();
    expect(view.first()).toBe(reading);
    expect(view.screen.screen.join('\n')).toContain('New activity below');
    view.keyboard.write('\r');
    await settle();
    expect(view.submitted).toEqual(['about this']);
    expect(view.screen.screen.join('\n')).toContain('entry-120-row-0');
  });

  it('stays nearby when the entry being read merges into an earlier one', async () => {
    const view = await open();
    view.wheel(up.repeat(12));
    await settle();
    const id = Number(/entry-(\d+)/.exec(view.first()!)![1]);
    view.update(history.filter((_, index) => index !== id));
    await settle();
    expect(view.first()).toContain(`entry-${id - 1}-row-0`);
    view.wheel(down);
    await settle();
    expect(view.screen.screen.join('\n')).toContain('pgup/pgdn');
  });
});
