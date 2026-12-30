import React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Box, Text } from 'ink';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { ConversationView } from '../ConversationView.js';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import { Prompt } from './helpers/prompt.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { page } from '../../pages/page.js';
import { PageView } from '../../pages/PageView.js';
import type { TerminalInputStream } from '../../../utils/terminalInput.js';
import type { Message } from '../../../types/index.js';
import type { CompletionProvider } from '../../../services/CompletionProvider.js';

class Stdout extends EventEmitter {
  columns = 80;
  rows = 24;
  isTTY = true;
  frames: string[] = [];
  write = (value: string) => { this.frames.push(value); return true; };
}
class Stdin extends PassThrough {
  isTTY = true;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
const mounts: Array<{ unmount: () => void }> = [];
afterEach(() => mounts.splice(0).forEach(instance => instance.unmount()));
const settle = () => new Promise(resolve => setTimeout(resolve, 80));
const strip = (value: string) => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function surface(messages: Message[] = [], options: { rows?: number; columns?: number; stream?: string; draft?: string; footer?: React.ReactNode } = {}) {
  return <TerminalContext.Provider value={deriveWidths(options.columns ?? 80, options.rows ?? 24)}>
    <BottomAlignedLayout historyKey={0} footer={options.footer ?? <Box flexDirection="column">
      <Text>READY</Text><Prompt key={options.draft} text={options.draft}/><Text>MODEL</Text>
    </Box>}>
      <ConversationView messages={messages} streamingContent={options.stream} transcriptViewKey={0} config={{ model: 'test' }}/>
    </BottomAlignedLayout>
  </TerminalContext.Provider>;
}
function mount(node: React.ReactElement, debug = true) {
  const stdout = new Stdout();
  const stdin = new Stdin();
  const instance = render(node, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, debug,
    // Ink otherwise writes only the final frame whenever CI is set.
    exitOnCtrlC: false, patchConsole: false, interactive: true });
  mounts.push(instance);
  return { stdout, stdin, instance };
}

describe('bottom interaction layout', () => {
  it('anchors idle and short-history controls while preserving the newly committed message', async () => {
    const { stdout, instance } = mount(surface());
    await settle();
    const idle = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!).split('\n');
    expect(idle.findIndex(line => line.includes('MODEL'))).toBe(stdout.rows - 1);
    instance.rerender(surface([{ id: 'one', role: 'user', content: 'FIRST MESSAGE' }]));
    await settle();
    const committed = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!).split('\n');
    expect(committed.filter(line => line.includes('FIRST MESSAGE'))).toHaveLength(1);
    expect(committed.findIndex(line => line.includes('MODEL'))).toBe(stdout.rows - 1);
  });

  it('keeps live frames bounded and omits offscreen history during streaming', async () => {
    const messages: Message[] = Array.from({ length: 50 }, (_, i) => ({ id: String(i), role: 'user', content: `HISTORY ${i}`, timestamp: i }));
    const { stdout, instance } = mount(surface(messages), false);
    await settle();
    const start = stdout.frames.length;
    for (let i = 0; i < 4; i++) {
      instance.rerender(surface(messages, { stream: 'stream '.repeat(400 + i) }));
      await settle();
    }
    const updates = stdout.frames.slice(start).join('');
    expect(updates).not.toContain('\x1b[2J');
    expect(updates).not.toContain('\x1b[3J');
    expect(updates).not.toContain('HISTORY 0');
    expect(updates).toContain('MODEL');
    instance.rerender(surface(messages, { rows: 14, columns: 50, stream: 'stream '.repeat(500) }));
    await settle();
    expect(stdout.frames.slice(start).map(strip).join('')).not.toMatch(/MODEL[^\n]*stream/);
  });

  it('keeps long drafts and modal controls within a small resized viewport', async () => {
    const { stdout, instance } = mount(surface([], { draft: 'draft\n'.repeat(100) }));
    await settle();
    instance.rerender(surface([], { rows: 12, columns: 40, draft: 'draft\n'.repeat(100) }));
    await settle();
    const small = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!).split('\n');
    expect(small.findIndex(line => line.includes('MODEL'))).toBe(11);
    instance.rerender(surface([], { rows: 12, columns: 40,
      footer: <Box flexDirection="column"><Text>{'Modal\n'.repeat(6)}</Text><Text>APPROVE / CANCEL</Text></Box> }));
    await settle();
    const modal = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!).split('\n');
    expect(modal.findIndex(line => line.includes('APPROVE / CANCEL'))).toBe(11);
  });

  it('remeasures locally opened completion menus without moving the footer offscreen', async () => {
    const completionProvider = { getCompletions: async () => Array.from({ length: 20 }, (_, i) => ({
      value: `command${i}`, type: 'command', insertText: `/command${i}`, replaceStart: 0, replaceEnd: 3,
    })) } as unknown as CompletionProvider;
    const { stdout, stdin } = mount(surface([], { rows: 14, columns: 50, footer:
      <Box flexDirection="column"><Text>READY</Text>
        <Prompt completions={completionProvider}/>
        <Text>MODEL</Text>
      </Box> }));
    await settle();
    stdin.write('/co');
    await new Promise(resolve => setTimeout(resolve, 250));
    const opened = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!);
    expect(opened).toContain('command0');
    expect(opened.split('\n').findIndex(line => line.includes('MODEL'))).toBe(13);
    stdin.write('\u001b');
    await settle();
    const closed = strip(stdout.frames.findLast(frame => strip(frame).trim().length > 0)!);
    expect(closed).not.toContain('command0');
    expect(closed.split('\n').findIndex(line => line.includes('MODEL'))).toBe(13);
  });

  it('pins the prompt for the turn being read even with a newer prompt below', async () => {
    const { stdout, stdin, instance } = mount(surface([
      { id: 'a', role: 'user', content: 'Earlier\nquestion', timestamp: 1 },
      { id: 'b', role: 'assistant', content: 'Long reply text. '.repeat(500), timestamp: 2 },
      { id: 'c', role: 'user', content: 'Latest question', timestamp: 3 },
    ]));
    await settle();
    const latest = strip(stdout.frames.findLast(value => strip(value).trim().length > 0) ?? '');
    expect(latest).toContain('Latest question');
    expect(latest.trimStart().split('\n')[0]).toContain('Earlier question');
    stdin.write('\x1b[5~');
    await settle();
    const frame = strip(stdout.frames.findLast(value => strip(value).trim().length > 0) ?? '');
    expect(frame.trimStart().split('\n')[0]).toContain('Earlier question');
    instance.unmount();
  });

  it('keeps a history anchor across new replies and resizes, then returns to the live draft', async () => {
    const messages: Message[] = Array.from({ length: 100 }, (_, i) =>
      ({ role: 'user', content: 'ENTRY-' + String(i).padStart(3, '0'), id: String(i), timestamp: i + 1 }));
    const { stdout, stdin, instance } = mount(surface(messages, { draft: 'unsent' }));
    const frame = () => strip(stdout.frames.findLast(value => strip(value).trim().length > 0) ?? '');
    await settle();
    expect(frame()).toContain('ENTRY-099');
    expect(frame()).not.toContain('ENTRY-000');
    stdin.write('\x1b[5~');
    await settle();
    const reading = frame().match(/ENTRY-\d+/)?.[0];
    expect(reading).toBeDefined();
    expect(frame()).not.toContain('ENTRY-099');
    const more: Message[] = [...messages, { id: 'new', role: 'assistant', content: 'NEW RESPONSE', timestamp: 150 }];
    instance.rerender(surface(more, { rows: 16, columns: 48, draft: 'unsent' }));
    await settle();
    expect(frame().match(/ENTRY-\d+/)?.[0]).toBe(reading);
    expect(frame()).not.toContain('NEW RESPONSE');
    stdin.write('\x1b');
    await settle();
    expect(frame()).toContain('NEW RESPONSE');
    expect(frame()).toContain('unsent');
  });

  it('searches past the mounted window, cycles matches and resets on conversation switch', async () => {
    const messages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      role: 'user', content: i === 0 || i === 4 ? 'MATCH-' + i : 'ordinary-' + i, id: String(i), timestamp: i + 1,
    }));
    const { stdout, stdin, instance } = mount(surface(messages));
    const frame = () => strip(stdout.frames.findLast(value => strip(value).trim().length > 0) ?? '');
    await settle();
    stdin.write('\x06');
    await settle();
    stdin.write('nothing');
    await settle();
    stdin.write('\x15');
    await settle();
    stdin.write('match');
    await settle();
    expect(frame()).toContain('Find match');
    expect(frame().match(/MATCH-\d+/)?.[0]).toBe('MATCH-4');
    stdin.write('\r');
    await settle();
    expect(frame().match(/MATCH-\d+/)?.[0]).toBe('MATCH-0');
    instance.rerender(<BottomAlignedLayout historyKey="other" footer={<Text>OTHER</Text>}>
      <ConversationView messages={messages} transcriptViewKey={1}/>
    </BottomAlignedLayout>);
    await settle();
    expect(frame()).not.toContain('Find match');
    expect(frame()).toContain('ordinary-79');
  });

  it('gives the wheel to what is under it: the list that is open, or the conversation above', async () => {
    let turn!: (event: { kind: 'wheel'; wheel: 'up' | 'down'; row: number; column: number }) => void;
    const mouseInput = { onMouse: (listener: typeof turn) => { turn = listener; return () => {}; } } as unknown as TerminalInputStream;
    const messages: Message[] = Array.from({ length: 100 }, (_, i) =>
      ({ role: 'user', content: 'ENTRY-' + String(i).padStart(3, '0'), id: String(i), timestamp: i + 1 }));
    const rows = Array.from({ length: 40 }, (_, at) => ({ id: String(at), label: `Row ${at}` }));
    const { stdout } = mount(<TerminalContext.Provider value={deriveWidths(80, 24)}>
      <BottomAlignedLayout historyKey={0} mouseInput={mouseInput} footer={
        <Box height={12} flexDirection="column"><KeyScope scope="surface">
          <PageView sources={[page('rows', () => ({ kind: 'list', title: 'Rows', rows }))]} close={() => {}} open={() => {}} notify={() => {}} report={() => {}}/>
        </KeyScope></Box>
      }>
        <ConversationView messages={messages} transcriptViewKey={0} config={{ model: 'test' }}/>
      </BottomAlignedLayout>
    </TerminalContext.Provider>);
    const frame = () => strip(stdout.frames.findLast(value => strip(value).trim().length > 0) ?? '');
    await settle();
    expect(frame()).toContain('Rows · 1 of 40');
    expect(frame()).toContain('ENTRY-099');
    turn({ kind: 'wheel', wheel: 'down', row: 20, column: 5 });
    await settle();
    expect(frame()).toContain('Rows · 4 of 40');
    expect(frame()).toContain('ENTRY-099');
    turn({ kind: 'wheel', wheel: 'up', row: 2, column: 5 });
    await settle();
    expect(frame()).toContain('Rows · 4 of 40');
    expect(frame()).not.toContain('ENTRY-099');
  });
});
