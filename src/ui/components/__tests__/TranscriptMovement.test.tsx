/** Replays agent turns through Ink's production writer and checks how far the transcript moves. */
import React from 'react';
import { Box, Text } from 'ink';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { ConversationPane } from '../ConversationPane.js';
import { ConversationStatus, IdleStatus } from '../ConversationStatus.js';
import { Prompt } from './helpers/prompt.js';
import { TerminalProvider } from '../../contexts/TerminalContext.js';
import { MOTION } from '../../theme/glyphs.js';
import { selectThinking, useConversationSelector } from '../../hooks/useConversationSelector.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ConversationViewStore } from '@services/ConversationViewStore.js';
import { reconstructToolCallsFromMessages } from '@services/conversationTools.js';
import { ActivityEventType as E, type Message } from '@shared/index.js';
import { TerminalKeyboard, TerminalScreen, verticalShift } from './helpers/TerminalScreen.js';

const settle = (ms = 150) => new Promise<void>(resolve => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

function Shell({ store, stream }: { store: ConversationViewStore; stream: ActivityStream }) {
  const thinking = useConversationSelector(store, selectThinking);
  return <BottomAlignedLayout historyKey={0} footer={<Box flexDirection="column">
    <ConversationStatus source={store} activityStream={stream}/>
    {!thinking && <IdleStatus source={store}/>}
    <Prompt/><Text>MODEL</Text>
  </Box>}>
    <ConversationPane source={store} transcriptViewKey={0} config={{ model: 'test' }}/>
  </BottomAlignedLayout>;
}

async function openConversation() {
  const stream = new ActivityStream();
  const messages: Message[] = Array.from({ length: 30 }, (_, index) => ({
    id: `history-${index}`, role: 'assistant', content: `HISTORY-${index}`, timestamp: index + 1,
  }));
  const store = new ConversationViewStore(stream, () => messages,
    items => reconstructToolCallsFromMessages(items, { get: () => null }));
  const screen = new TerminalScreen(100, 40);
  const keyboard = new TerminalKeyboard();
  const app = render(<TerminalProvider><Shell store={store} stream={stream}/></TerminalProvider>, {
    stdin: keyboard as unknown as NodeJS.ReadStream, stdout: screen as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false, interactive: true, alternateScreen: true, incrementalRendering: true,
  });
  cleanups.push(() => { app.unmount(); store.close(); });
  await settle(300);

  let nextId = 0;
  const emit = (type: E, data: Record<string, unknown> = {}, id = `event-${nextId++}`) =>
    stream.emit({ type, id, data, timestamp: Date.now() });
  const add = (message: Message) => {
    messages.push(message);
    emit(E.CONVERSATION_MESSAGE_ADDED, { message });
  };
  /** Rows the transcript moved on each frame painted by one step. Negative is up. */
  const movement = async (step: () => void | Promise<void>): Promise<number[]> => {
    const first = screen.frames.length - 1;
    await step();
    await settle();
    const frames = screen.frames.slice(first).map(transcriptRows);
    return frames.slice(1).map((frame, index) => verticalShift(frames[index]!, frame) ?? NaN).filter(shift => shift !== 0);
  };
  const submit = () => {
    add({ id: 'prompt', role: 'user', content: 'Please fix it', timestamp: Date.now() });
    emit(E.AGENT_START);
    emit(E.MODEL_REQUEST_START);
  };
  const think = () => {
    emit(E.THOUGHT_CHUNK, { chunk: 'considering' });
    emit(E.THOUGHT_COMPLETE, { thinking: 'considering' });
  };
  const start = (id: string, names: string[], content = '') => {
    emit(E.MODEL_REQUEST_END);
    add({ id, role: 'assistant', content, timestamp: Date.now(), tool_calls: names.map((name, index) =>
      ({ id: `${id}-${index}`, type: 'function', function: { name, arguments: {} } })) });
    names.forEach((toolName, index) => {
      emit(E.TOOL_CALL_START, { toolName, arguments: {} }, `${id}-${index}`);
      emit(E.TOOL_EXECUTION_START, {}, `${id}-${index}`);
    });
  };
  const finish = (id: string, names: string[]) => {
    names.forEach((toolName, index) => emit(E.TOOL_CALL_END,
      { toolName, success: true, result: { success: true, content: 'ok' } }, `${id}-${index}`));
    emit(E.MODEL_REQUEST_START);
  };
  const type = async (text: string) => {
    for (let index = 0; index < text.length; index += 20) {
      emit(E.ASSISTANT_CHUNK, { chunk: text.slice(index, index + 20) });
      await settle(55);
    }
  };
  const complete = (content: string) => {
    emit(E.MODEL_REQUEST_END);
    const message: Message = { id: 'answer', role: 'assistant', content, timestamp: Date.now() };
    add(message);
    emit(E.ASSISTANT_MESSAGE_COMPLETE, { message, content });
  };
  return { screen, keyboard, emit, movement, submit, think, start, finish, type, complete };
}

/** Rows above the status row; tool rows animate, so they cannot serve as landmarks. */
function transcriptRows(frame: readonly string[]): string[] {
  const footer = frame.findLastIndex(line => /esc interrupt|pgup history/.test(line));
  const moving = new RegExp(`^[\\s│]*[${MOTION.active}${MOTION.scan}${MOTION.flow}${MOTION.waiting}━]|[─━]+ \\d+/\\d+`);
  return frame.slice(0, footer < 0 ? undefined : footer).filter(line => !moving.test(line));
}

const REPLY = ['## Result', '', 'The fix is **done** and `keeps` behaviour. '.repeat(5), '', '- one', '- two', '',
  '```ts', ...Array.from({ length: 12 }, (_, index) => `const value${index} = ${index};`), '```', '',
  '| Name | Value |', '|---|---|', '| a | 1 |', '', 'Last paragraph.'].join('\n');

describe('transcript movement', () => {
  it('does not move while tools start and finish after the first', async () => {
    const turn = await openConversation();
    await turn.movement(turn.submit);
    // The first call opens the slot and its summary; both only push content up.
    const first = [
      ...await turn.movement(turn.think),
      ...await turn.movement(() => turn.start('one', ['read'])),
      ...await turn.movement(() => turn.finish('one', ['read'])),
    ];
    expect(first.every(shift => shift < 0)).toBe(true);

    for (const [id, names] of [['two', ['grep']], ['three', ['bash']], ['four', ['read', 'read', 'grep']]] as const) {
      expect(await turn.movement(turn.think), `${id} thinking`).toEqual([]);
      expect(await turn.movement(() => turn.start(id, [...names])), `${id} start`).toEqual([]);
      expect(await turn.movement(() => turn.finish(id, [...names])), `${id} finish`).toEqual([]);
    }
  });

  it('holds back a new tool, then paints it at its final height', async () => {
    const turn = await openConversation();
    await turn.movement(turn.submit);
    expect(await turn.movement(() => turn.start('one', ['bash']))).toEqual([]);
    expect(await turn.movement(() => settle(5_000))).toEqual([-2]);
  }, 15_000);

  it('streams a reply upward in its final form and changes nothing when it completes', async () => {
    const turn = await openConversation();
    await turn.movement(turn.submit);
    await turn.movement(() => turn.start('one', ['read']));
    await turn.movement(() => turn.finish('one', ['read']));
    const streaming = await turn.movement(() => turn.type(REPLY));
    expect(streaming.filter(shift => !(shift < 0))).toEqual([]);

    const streamed = transcriptRows(turn.screen.screen);
    expect(streamed.join('\n')).toMatch(/┌─ ts[\s\S]*│ Name[\s\S]*Last paragraph\./);
    expect(await turn.movement(() => turn.complete(REPLY))).toEqual([]);
    expect(transcriptRows(turn.screen.screen)).toEqual(streamed);
    expect(await turn.movement(() => turn.emit(E.AGENT_END))).toEqual([]);
    expect(transcriptRows(turn.screen.screen)).toEqual(streamed);
  }, 30_000);

  it('keeps the reading position in a reply that grows and then completes', async () => {
    const turn = await openConversation();
    await turn.movement(turn.submit);
    const lines = Array.from({ length: 80 }, (_, index) => `LINE-${index} of the reply`);
    turn.emit(E.ASSISTANT_CHUNK, { chunk: lines.slice(0, 60).join('\n\n') });
    await settle();
    turn.keyboard.write('\x1b[5~');
    await settle();
    const reading = turn.screen.screen.slice(0, 20);
    expect(reading.join('\n')).toContain('LINE-');
    turn.emit(E.ASSISTANT_CHUNK, { chunk: `\n\n${lines.slice(60).join('\n\n')}` });
    await settle();
    expect(turn.screen.screen.slice(0, 20)).toEqual(reading);
    turn.complete(lines.join('\n\n'));
    turn.emit(E.AGENT_END);
    await settle();
    expect(turn.screen.screen.slice(0, 20)).toEqual(reading);
  });

  it('releases the tool slot when a turn ends without a reply', async () => {
    const turn = await openConversation();
    await turn.movement(turn.submit);
    await turn.movement(() => turn.start('one', ['read']));
    await turn.movement(() => turn.finish('one', ['read']));
    expect(await turn.movement(() => turn.emit(E.AGENT_END, { interrupted: true }))).toEqual([2]);
  });
});
