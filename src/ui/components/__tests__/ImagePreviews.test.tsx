import React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { render } from './helpers/keys.js';
import sharp from 'sharp';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Message, ToolCallState } from '@shared/index.js';
import { TerminalImages } from '@services/TerminalImages.js';
import { attachDroppedImages, clearImageAttachments } from '@services/ImageAttachments.js';
import { boundToolCalls } from '@services/conversationBounds.js';
import { reconstructToolCallsFromMessages } from '@services/conversationTools.js';
import { TerminalImagesContext } from '../../contexts/TerminalImagesContext.js';
import { planImagePreviews } from '../../utils/imagePreviews.js';
import { TerminalInputStream } from '@utils/terminalInput.js';
import { PointerProvider } from '../../contexts/PointerContext.js';
import { ImageStrip } from '../ImageStrip.js';
import { ConversationView } from '../ConversationView.js';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { TerminalProvider } from '../../contexts/TerminalContext.js';
import { Text } from 'ink';
import { Prompt } from './helpers/prompt.js';

class Stdout extends EventEmitter {
  columns = 100; rows = 60; isTTY = true; frame = '';
  write = (frame: string) => { this.frame = frame; return true; };
}
class Stdin extends PassThrough {
  isTTY = true; setRawMode = () => this; ref = () => this; unref = () => this;
}

const CELL = '\u{10EEEE}\u0305\u0305';
/** Previews on screen, counted by their top-left cell. */
const previews = (frame: string) => frame.split(CELL).length - 1;

let samples: string[];
let unmount: (() => void) | undefined;

beforeAll(async () => {
  samples = await Promise.all(Array.from({ length: 6 }, async (_, index) =>
    (await sharp({ create: { width: 10 + index, height: 10, channels: 3, background: 'red' } }).png().toBuffer()).toString('base64')));
});
afterEach(() => { unmount?.(); unmount = undefined; clearImageAttachments(); });

function show(node: React.ReactNode, enabled = true) {
  const stdout = new Stdout();
  const write = vi.fn();
  const images = new TerminalImages(write);
  if (enabled) images.enable();
  ({ unmount } = render(<TerminalImagesContext.Provider value={images}>{node}</TerminalImagesContext.Provider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: new Stdin() as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  }));
  return { stdout, write };
}

const read = (id: number, images: string[]): ToolCallState => ({
  id: `read-${id}`, toolName: 'read', status: 'success', startTime: id, endTime: id + 1,
  arguments: { file_path: `/tmp/${id}.png` }, images,
});
const user = (images?: string[]): Message => ({ id: 'user', role: 'user', content: '[Image #1] compare', timestamp: 1, images });
const conversation = (messages: Message[], calls: ToolCallState[]) =>
  <ConversationView messages={messages} activeToolCalls={calls} transcriptViewKey={0}/>;

describe('conversation previews', () => {
  it('draws the full expanded image and collapses from its far corner', async () => {
    const source = new Stdin();
    const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
    const data = (await sharp({ create: { width: 30, height: 10, channels: 3, background: 'red' } })
      .png().toBuffer()).toString('base64');
    const { stdout } = show(
      <PointerProvider input={input} tracking terminalRows={() => 60} write={sequence => {
        if (sequence === '\x1b[6n') source.emit('data', '\x1b[20;1R');
      }}>
        <ImageStrip images={[data]} width={100}/>
      </PointerProvider>
    );
    // The bottom image row is immediately above the reported cursor.
    const click = (column: number) => source.emit('data', `\x1b[<0;${column};19M\x1b[<0;${column};19m`);
    const widths = () => stdout.frame.split('\n').map(line => line.split('\u{10EEEE}').length - 1).filter(Boolean);
    await vi.waitFor(() => expect(widths()).toEqual(Array(4).fill(16)));
    click(1);
    // The full width, which this wide image reaches before the screen's height.
    await vi.waitFor(() => expect(widths()).toEqual(Array(17).fill(100)));
    click(100);
    await vi.waitFor(() => expect(widths()).toEqual(Array(4).fill(16)));
  });

  it('scrolls through an expanded image', async () => {
    const source = new Stdin();
    const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
    const data = (await sharp({ create: { width: 10, height: 40, channels: 3, background: 'red' } })
      .png().toBuffer()).toString('base64');
    // Fits the window beside the preview, but not beside the expanded image.
    const reply: Message = { id: 'reply', role: 'assistant', content: Array(20).fill('line').join('\n\n'), timestamp: 2 };
    let cursorRow = 0;
    const { stdout } = show(
      <TerminalProvider>
        <PointerProvider input={input} tracking terminalRows={() => 60} write={sequence => {
          if (sequence === '\x1b[6n') source.emit('data', `\x1b[${cursorRow};1R`);
        }}>
          <BottomAlignedLayout historyKey={0} mouseInput={input} footer={<Text>footer</Text>}>
            {conversation([user([data]), reply], [])}
          </BottomAlignedLayout>
        </PointerProvider>
      </TerminalProvider>
    );
    const wheel = (button: number) => source.emit('data', `\x1b[<${button};1;1M`);
    const rows = () => stdout.frame.split('\n');
    const imageRow = () => rows().findIndex(line => line.includes(CELL));
    await vi.waitFor(() => expect(imageRow()).toBeGreaterThanOrEqual(0));
    cursorRow = stdout.rows; // A full-screen frame leaves the cursor on the last row.
    const row = imageRow() + 1;
    const column = stripVTControlCharacters(rows()[row - 1]!).indexOf('\u{10EEEE}') + 1;
    source.emit('data', `\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`);
    const imageRows = () => rows().filter(line => line.includes('\u{10EEEE}')).length;
    await vi.waitFor(() => expect(imageRows()).toBeGreaterThan(10));
    // The top is above the window until it is scrolled to.
    expect(stdout.frame).not.toContain(CELL);
    for (let i = 0; i < 40; i++) wheel(64);
    await vi.waitFor(() => expect(stdout.frame).toContain(CELL));
  });

  it('shows the message image above its text and new images from grouped reads below them', async () => {
    const { stdout } = show(conversation([user([samples[0]!])], [
      read(2, [samples[0]!]), read(3, [samples[1]!]), read(4, [samples[1]!]),
    ]));
    await vi.waitFor(() => expect(previews(stdout.frame)).toBe(2));
    const first = stdout.frame.indexOf(CELL);
    const last = stdout.frame.lastIndexOf(CELL);
    expect(first).toBeLessThan(stdout.frame.indexOf('[Image #1] compare'));
    expect(last).toBeGreaterThan(stdout.frame.indexOf('Read 3 files'));
  });

  it('counts images beyond one row', async () => {
    const { stdout } = show(conversation([user()], samples.map((sample, index) => read(index + 2, [sample]))));
    await vi.waitFor(() => expect(previews(stdout.frame)).toBe(4));
    expect(stdout.frame).toContain('+2 more');
  });

  it('leaves the conversation unchanged where images cannot be drawn', () => {
    const calls = [read(2, [samples[1]!])];
    const { stdout, write } = show(conversation([user([samples[0]!])], calls), false);
    const { stdout: plain } = show(conversation([user()], calls.map(({ images: _images, ...call }) => call)), false);
    expect(stdout.frame).toBe(plain.frame);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('prompt previews', () => {
  it('shows attachments above the draft that names them', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'preview-'));
    const file = path.join(directory, 'a.png');
    await sharp(Buffer.from(samples[0]!, 'base64')).toFile(file);
    const text = `${attachDroppedImages(file)} what is this`;
    await rm(directory, { recursive: true });
    const { stdout } = show(<Prompt text={text}/>);
    await vi.waitFor(() => expect(previews(stdout.frame)).toBe(1));
    expect(stdout.frame.indexOf(CELL)).toBeLessThan(stdout.frame.indexOf('[Image #1]'));
  });
});

describe('planImagePreviews', () => {
  const tool = (key: string, ...images: string[]) => ({ key, startsTurn: false, images });
  const turn = (key: string, ...images: string[]) => ({ key, startsTurn: true, images });

  it('shows an image once per turn', () => {
    const plan = planImagePreviews([turn('u1', 'a'), tool('t1', 'a', 'b', 'b'), tool('t2', 'b'), turn('u2'), tool('t3', 'b')]);
    expect([...plan]).toEqual([['t1', { images: ['b'], hidden: 0 }], ['t3', { images: ['b'], hidden: 0 }]]);
  });

  it('only counts images once a turn has shown enough', () => {
    const plan = planImagePreviews(Array.from({ length: 14 }, (_, index) => tool(`t${index}`, `image-${index}`)));
    expect(plan.get('t11')).toEqual({ images: ['image-11'], hidden: 0 });
    expect(plan.get('t12')).toEqual({ images: [], hidden: 1 });
  });
});

describe('retained images', () => {
  it('keeps images whole beside bounded output, dropping the oldest beyond the total', () => {
    const large = 'x'.repeat(9 * 1024 * 1024);
    const [older, newer] = boundToolCalls([
      { ...read(1, [large]), output: 'y'.repeat(200_000) }, { ...read(2, [large]), output: 'y'.repeat(200_000) },
    ]);
    expect(newer!.images).toEqual([large]);
    expect(newer!.output!.length).toBeLessThan(64 * 1024);
    expect(older!.images).toBeUndefined();
    expect(older!.toolName).toBe('read');
  });

  it('restores images when a session is resumed', () => {
    const [call] = reconstructToolCallsFromMessages([
      { role: 'assistant', content: '', timestamp: 1, tool_calls: [{ id: 'r', type: 'function', function: { name: 'read', arguments: {} } }] },
      { role: 'tool', content: '', timestamp: 2, tool_call_id: 'r', images: ['data'] },
    ], { get: () => undefined });
    expect(call!.images).toEqual(['data']);
  });
});
