/** Drags over a real conversation painted by Ink's production writer. */
import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, Text } from 'ink';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalInputStream } from '@utils/terminalInput.js';
import type { Message, ToolCallState } from '@shared/index.js';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { ConversationView } from '../ConversationView.js';
import { Prompt } from './helpers/prompt.js';
import { PointerProvider } from '../../contexts/PointerContext.js';
import { TerminalProvider } from '../../contexts/TerminalContext.js';
import { TerminalKeyboard, TerminalScreen } from './helpers/TerminalScreen.js';

class Source extends EventEmitter {
  isTTY = true;
  setEncoding = () => this;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
interface State { messages: Message[]; stream?: string; tools?: ToolCallState[]; expandTools?: boolean; frozen?: boolean }

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

const reply = (id: number, content: string): Message => ({ id: `m${id}`, role: 'assistant', content, timestamp: id + 1 });
const prompt = (id: number, content: string): Message => ({ id: `m${id}`, role: 'user', content, timestamp: id + 1 });
const history = (count: number) => Array.from({ length: count }, (_, id) => reply(id, `first ${id}\n\nsecond ${id}`));

async function open(initial: State, columns = 60, rows = 30) {
  const source = new Source();
  const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
  const onSelect = vi.fn<(text: string | null) => void>();
  const onToggle = vi.fn();
  const view = ({ messages, stream, tools, expandTools, frozen }: State) => <TerminalProvider>
    <PointerProvider input={input} tracking={!!frozen} terminalRows={() => rows} write={sequence => {
      if (sequence === '\x1b[6n') queueMicrotask(() => source.emit('data', `\x1b[${rows};1R`));
    }}>
      <BottomAlignedLayout historyKey={0} mouseInput={input} onSelect={onSelect} footer={<Box flexDirection="column">
        <Prompt/><Text>STATUS</Text>
      </Box>}>
        <ConversationView messages={messages} streamingContent={stream} streamingKey="reply" activeToolCalls={tools}
          expandTools={expandTools} onToggleToolCall={frozen ? undefined : onToggle} transcriptViewKey={0} config={{ model: 'test' }}/>
      </BottomAlignedLayout>
    </PointerProvider>
  </TerminalProvider>;
  const screen = new TerminalScreen(columns, rows);
  const keyboard = new TerminalKeyboard();
  const app = render(view(initial), {
    stdin: keyboard as unknown as NodeJS.ReadStream, stdout: screen as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false, interactive: true, alternateScreen: true, incrementalRendering: true,
  });
  cleanups.push(() => app.unmount());
  await settle(250);
  /** Screen position of the first or last character of some visible text. */
  const find = (text: string, end = false) => {
    const row = screen.screen.findIndex(line => line.includes(text));
    if (row < 0) throw new Error(`${text} is not visible in\n${screen.screen.join('\n')}`);
    return { row: row + 1, column: screen.screen[row]!.indexOf(text) + 1 + (end ? text.length - 1 : 0) };
  };
  type Cell = ReturnType<typeof find>;
  const mouse = (code: number, { row, column }: Cell, final = 'M') => source.emit('data', `\x1b[<${code};${column};${row}${final}`);
  const press = (at: Cell) => mouse(0, at);
  const drag = (at: Cell) => mouse(32, at);
  const release = (at: Cell) => mouse(0, at, 'm');
  const select = async (from: Cell, to: Cell) => {
    press(from);
    drag(to);
    release(to);
    await settle();
    return onSelect.mock.lastCall?.[0];
  };
  const highlighted = () => screen.highlighted.map(line => line.trimEnd()).filter(Boolean);
  return { screen, keyboard, find, mouse, press, drag, release, select, highlighted, onSelect, onToggle,
    update: (state: State) => app.rerender(view(state)) };
}

describe('selecting conversation text', () => {
  it('copies what was dragged over, highlights it and moves nothing', async () => {
    const view = await open({ messages: [reply(0, 'alpha beta gamma\n\ndelta epsilon')] });
    const before = view.screen.screen;
    expect(await view.select(view.find('beta'), view.find('delta', true))).toBe('beta gamma\n\ndelta');
    expect(view.highlighted()).toEqual(['beta gamma', 'delta']);
    expect(view.screen.screen).toEqual(before);
    // The same text, dragged upward.
    expect(await view.select(view.find('delta', true), view.find('beta'))).toBe('beta gamma\n\ndelta');
  });

  it('joins lines the terminal width broke and keeps real ones', async () => {
    const long = Array.from({ length: 30 }, (_, index) => `word${index}`).join(' ');
    const url = `https://example.com/${'path/'.repeat(20)}end`;
    const quote = Array.from({ length: 20 }, (_, index) => `quoted${index}`).join(' ');
    const view = await open({ messages: [prompt(0, `${long}\nnext line`), reply(1, `${long}\n\n- item ${long}\n- short\n\n${url}\n\n> ${quote}\n> tail`)] },
      60, 60);
    expect(view.screen.screen.join('\n')).not.toContain(long);
    expect(await view.select(view.find('word0'), view.find('tail', true))).toBe(
      `${long}\nnext line\n\n${long}\n\n  • item ${long}\n  • short\n\n${url}\n\n${quote}\ntail`);
  });

  it('copies code without its frame, exactly as written', async () => {
    const code = ['function run() {', `  return "${'x'.repeat(70)}";`, '', '\tif (a  &&  b) {', '  }', '}'];
    const view = await open({ messages: [reply(0, `Before\n\n\`\`\`ts\n${code.join('\n')}\n\`\`\`\n\nAfter`)] });
    const copied = code.join('\n').replace('\t', '    ');
    expect(await view.select(view.find('function'), { row: view.find('└').row, column: 50 })).toBe(copied);
    expect(await view.select(view.find('Before'), view.find('After', true))).toBe(`Before\n\n${copied}\n\nAfter`);
    expect(view.highlighted().join('')).not.toMatch(/[│┌└┊]/);
  });

  it('handles wide characters, emoji and tables', async () => {
    const view = await open({ messages: [reply(0, '東京 ✅ done 👍🏽 end\n\n| Name | Value |\n|---|---|\n| a | 1 |')] });
    const row = view.screen.screen.findIndex(line => line.includes('東')) + 1;
    const table = view.find('└');
    const copied = await view.select({ row, column: 1 }, { row: table.row, column: 60 });
    expect(copied).toContain('東京 ✅ done 👍🏽 end\n');
    expect(copied).toContain('Name  Value\na     1');
    // A wide character is taken from either of its cells.
    expect(await view.select({ row, column: view.find('東').column + 1 }, { row, column: view.find('東').column + 2 })).toBe('東京');
  });

  it('selects a word on double click and a whole wrapped line on triple click', async () => {
    const long = `see ./src/ui/App.tsx. ${Array.from({ length: 20 }, (_, index) => `word${index}`).join(' ')}`;
    const view = await open({ messages: [reply(0, long)] });
    const at = view.find('src/ui');
    view.press(at);
    view.release(at);
    expect(view.onSelect).not.toHaveBeenCalled();
    view.press(at);
    view.release(at);
    expect(view.onSelect).toHaveBeenLastCalledWith('./src/ui/App.tsx');
    view.press(at);
    view.release(at);
    expect(view.onSelect).toHaveBeenLastCalledWith(long);
  });

  it('scrolls while the pointer is held past an edge and copies rows that were never on one screen', async () => {
    const view = await open({ messages: history(60) });
    const from = view.find('second 59', true);
    view.press(from);
    view.drag({ row: 1, column: 1 });
    await settle(2500);
    const top = Number(/(?:first|second) (\d+)/.exec(view.screen.screen.slice(0, 4).join('\n'))![1]);
    expect(top).toBeLessThan(48);
    view.release({ row: 1, column: 1 });
    await settle();
    const lines = view.onSelect.mock.lastCall![0]!.split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(24);
    expect(lines.at(-1)).toBe('second 59');
    const all = history(60).flatMap(message => message.content.split('\n\n'));
    expect(lines).toEqual(all.slice(-lines.length));

    // Down again, from the top of the screen to the end of the conversation.
    view.press({ row: 5, column: 1 });
    view.drag({ row: 30, column: 5 });
    await settle(2500);
    view.release({ row: 30, column: 5 });
    await settle();
    expect(view.onSelect.mock.lastCall![0]).toMatch(/second 59$/);
  }, 20_000);

  it('keeps the selection on its text when the wheel scrolls', async () => {
    const view = await open({ messages: history(60) });
    await view.select(view.find('first 57'), view.find('second 57', true));
    const { row } = view.find('first 57');
    view.mouse(64, { row: 5, column: 5 });
    await settle();
    expect(view.find('first 57').row).toBe(row + 3);
    expect(view.highlighted()).toEqual(['first 57', 'second 57']);
  });

  it('holds the text still while a reply streams, then follows it again', async () => {
    const messages = history(20);
    const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n\n');
    const view = await open({ messages, stream: lines(20) });
    view.press(view.find('line 15'));
    view.drag(view.find('line 16', true));
    await settle();
    const before = view.screen.screen;
    view.update({ messages, stream: lines(26) });
    await settle();
    expect(view.screen.screen).toEqual(before);
    view.release(view.find('line 16', true));
    await settle();
    expect(view.onSelect).toHaveBeenLastCalledWith('line 15\n\nline 16');
    expect(view.screen.screen.join('\n')).toContain('line 25');
    expect(view.highlighted()).toEqual(['line 15', 'line 16']);
    expect(view.screen.screen.join('\n')).not.toContain('PgUp/PgDn');
  });

  it('clears on a click, on typing, and when the selected text changes', async () => {
    const view = await open({ messages: [reply(0, 'alpha beta')] });
    const choose = () => view.select(view.find('alpha'), view.find('alpha', true));
    await choose();
    expect(view.highlighted()).toEqual(['alpha']);
    view.press(view.find('beta'));
    view.release(view.find('beta'));
    await settle();
    expect(view.highlighted()).toEqual([]);
    expect(view.onSelect).toHaveBeenCalledTimes(1);

    await choose();
    view.keyboard.write('x');
    await settle();
    expect(view.highlighted()).toEqual([]);

    await choose();
    view.update({ messages: [reply(0, 'other beta')] });
    await settle();
    expect(view.highlighted()).toEqual([]);
  });

  it('previews individual calls in a finished agent group without a live store', async () => {
    const tools: ToolCallState[] = [
      { id: 'read', toolName: 'read', status: 'success', startTime: 2, endTime: 3,
        arguments: { file_path: 'main.ts' }, output: Array.from({ length: 35 }, (_, i) => `${i + 40}\tcode ${i}`).join('\n') },
      { id: 'bash', toolName: 'bash', status: 'success', startTime: 4, endTime: 5,
        arguments: { description: 'Test the build' }, output: 'Tests passed' },
    ];
    const state = { messages: [reply(0, 'Inspecting')], tools, frozen: true };
    const view = await open(state, 80, 32);
    const text = () => view.screen.screen.join('\n');
    const click = async (label: string) => {
      const at = view.find(label);
      view.press(at);
      view.release(at);
      await settle();
    };
    await click('Ran 1 command');
    await click('Read');
    expect(text()).toMatch(/40\s+code 0/);
    expect(text()).toContain('code 11');
    expect(text()).toContain('23 more');
    expect(text()).not.toMatch(/code 12|Tests passed/);
    await click('Read');
    expect(text()).not.toContain('code 0');
    await click('Bash');
    expect(text()).toContain('Tests passed');
    expect(tools.every(tool => tool.expanded === undefined)).toBe(true);
    view.update({ ...state, expandTools: true });
    await vi.waitFor(() => expect(text()).toContain('code 34'));
  });

  it('copies tool output without its arrow and reports a drag outside the conversation', async () => {
    const output = `first ${'long '.repeat(20)}end\nsecond`;
    const tools = [{ id: 't', toolName: 'custom', status: 'success', startTime: 5, endTime: 6, arguments: {}, output }] as unknown as ToolCallState[];
    const view = await open({ messages: [reply(0, 'Reply')], tools, expandTools: true });
    expect(await view.select(view.find('first'), view.find('second', true))).toBe(output);
    expect(await view.select(view.find('STATUS'), view.find('STATUS', true))).toBeNull();
  });
});
