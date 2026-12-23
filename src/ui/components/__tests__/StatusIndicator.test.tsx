import React from 'react';
import { EventEmitter } from 'events';
import { Owner, render, renderToString } from './helpers/keys.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ActiveModel, ConversationStatus, IdleStatus } from '../ConversationStatus.js';
import { EMPTY_CONVERSATION, frozenConversation } from '../../hooks/useConversationSelector.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import type { ToolCallState } from '@shared/index.js';
import { StatusIndicator } from '../StatusIndicator.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ConversationViewStore } from '@services/ConversationViewStore.js';
import { ActivityEventType } from '@shared/index.js';
import type { Scope } from '../../keys/keymap.js';
import { SPINNERS } from '../../theme/glyphs.js';

class FakeStdout extends EventEmitter {
  public frames: string[] = [];
  public columns = 80;
  write = (frame: string): boolean => {
    this.frames.push(frame);
    return true;
  };
}

const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function renderFrames(isProcessing: boolean): string[] {
  const stdout = new FakeStdout();
  const instance = render(<><Owner scope="composer"/><StatusIndicator isProcessing={isProcessing} /></>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  instance.unmount();
  return stdout.frames.map(stripAnsi).filter(frame => frame.trim());
}

describe('StatusIndicator layout invariant', () => {
  test('idle state consumes no terminal row', () => {
    expect(renderFrames(false)).toHaveLength(0);
  });

  const talk = frozenConversation({ ...EMPTY_CONVERSATION, messages: [{ role: 'user', content: 'Hello' }] });
  const idle = (columns: number, props: Partial<React.ComponentProps<typeof IdleStatus>> = {}, scope: Scope = 'composer') => renderToString(
    <TerminalContext.Provider value={deriveWidths(columns, 30)}>
      <Owner scope="composer"/><Owner scope="transcript"/><Owner scope="app"/><Owner scope={scope}/><IdleStatus source={talk} {...props}/>
    </TerminalContext.Provider>, { columns });

  test('the idle row says what the keys do, the state first', () => {
    expect(idle(100)).toMatch(/^ ○ Ready +pgup history · ctrl\+f find · ctrl\+o details$/);
    expect(idle(44)).toMatch(/^ ○ Ready +pgup history · ctrl\+f find$/);
    expect(idle(44, { noModel: true })).toContain('No model yet · /config setup');
  });

  test('the idle row offers nothing to read before there is a conversation', () => {
    expect(idle(100, { source: frozenConversation() }).trim()).toBe('○ Ready');
  });

  test('the idle row leaves scrolling to the row of a transcript that is scrolled back', () => {
    expect(idle(100, {}, 'browsing')).toMatch(/^ ○ Ready +ctrl\+f find · ctrl\+o details$/);
  });

  test('the idle row of an agent says how it ended and always how to leave', () => {
    expect(idle(100, { child: true, outcome: 'done' })).toMatch(/^ ✓ Completed .* · esc back to main$/);
    expect(idle(100, { child: true, outcome: 'error' })).toContain('✕ Failed');
    expect(idle(44, { child: true, outcome: 'cancelled' })).toMatch(/^ ⊘ Canceled .*esc back to main$/);
  });

  test('progress through the todo list says what it counts', () => {
    const registry = ServiceRegistry.getInstance();
    registry.registerInstance('todo_manager', { getTodos: () => [{ status: 'completed' }, { status: 'pending' }, { status: 'pending' }] } as never);
    try {
      expect(renderFrames(true).at(-1)).toContain('Thinking      · todo 1/3 · 0s · esc interrupt');
      // The time gives way before the label does.
      expect(renderToString(<TerminalContext.Provider value={deriveWidths(44, 16)}><Owner scope="composer"/><StatusIndicator isProcessing/></TerminalContext.Provider>,
        { columns: 44 })).toMatch(/Thinking +· todo 1\/3 · esc interrupt$/);
    }
    finally { registry['_services'].delete('todo_manager'); }
  });

  test('a running agent in view shows both how to stop it and how to leave it', () => {
    const status = (columns: number, props = {}) => renderToString(<TerminalContext.Provider value={deriveWidths(columns, 30)}>
      <Owner scope="composer"/><Owner scope="app"/><StatusIndicator isProcessing child {...props}/></TerminalContext.Provider>, { columns });
    expect(status(100)).toContain('ctrl+c stop · esc back to main');
    expect(status(44)).toMatch(/Thinking · 0s · ctrl\+c stop · esc back$/);
    // Ctrl+C clears what is written first.
    expect(status(100, { hasDraft: true })).not.toContain('ctrl+c');
    expect(status(100, { isCancelling: true })).toMatch(/Canceling .* · esc back to main/);
    expect(status(100)).not.toContain('esc interrupt');
  });

  test('the reason for a retry gives way before it is cut to nothing', () => {
    const retrying = (columns: number) => renderToString(<TerminalContext.Provider value={deriveWidths(columns, 30)}><Owner scope="composer"/>
      <StatusIndicator isProcessing retryAt={Date.now() + 4000} activity="Could not reach http://127.0.0.1:1"/></TerminalContext.Provider>, { columns });
    expect(retrying(100)).toContain('Retrying in 4s · Could not reach http://127.0.0.1:1 · 0s');
    expect(retrying(44)).toMatch(/Retrying in 4s · 0s · esc interrupt$/);
  });

  test('the footer identifies the active connection during failover', () => {
    const source = frozenConversation({ ...EMPTY_CONVERSATION, fallback: { connection: 'Local', model: 'B' } });
    expect(renderToString(<ActiveModel source={source} model="A" />)).toBe('Local · B');
    expect(renderToString(<ActiveModel source={frozenConversation()} model="A" />)).toBe('A');
  });

  test('active state is one concise row', () => {
    const frame = renderFrames(true).at(-1) ?? '';
    expect(frame.split('\n')).toHaveLength(1);
    expect(frame).toContain('Thinking');
    expect(frame).toContain('esc interrupt');
  });
});

const BLINK_GLYPHS = SPINNERS.blink;
const ARC_GLYPHS = SPINNERS.arc;
// The indicator sits at a fixed column (the row has one space of padding).
// Trimming would lose it entirely on the blink's blank frames, and matching
// anywhere in the row would be meaningless: '·' is also the row's separator.
const indicatorOf = (frame: string): string => frame.charAt(1);
// The blink's "off" frame is a blank, so a missing indicator would satisfy
// BLINK_GLYPHS on its own; pair it with proof the spinner is not there.
const expectBlinking = (frame: string): void => {
  expect(BLINK_GLYPHS).toContain(indicatorOf(frame));
  expect(ARC_GLYPHS).not.toContain(indicatorOf(frame));
};

/**
 * A request that has been sent but has produced nothing yet is a different state
 * from one that is streaming, and the row has to say so: prefill on a large
 * prompt can run for minutes behind an identical spinner, which reads as a hang.
 */
const conversationOn = (stream: ActivityStream) => {
  const store = new ConversationViewStore(stream, () => [], () => []);
  stream.emit({ id: 'turn', type: ActivityEventType.AGENT_START, timestamp: Date.now(), data: {} });
  return store;
};

describe('StatusIndicator request phase', () => {
  let activityStream: ActivityStream;
  let stdout: FakeStdout;
  let instance: ReturnType<typeof render>;

  beforeEach(async () => {
    activityStream = new ActivityStream();
    stdout = new FakeStdout();
    instance = render(<ConversationStatus source={conversationOn(activityStream)} activityStream={activityStream}/>, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    // Let the component's subscribe effect run before any event is emitted.
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  afterEach(() => {
    instance.unmount();
  });

  // The conversation gathers what is streamed for 50 ms before it says so.
  const lastFrame = async (): Promise<string> => {
    await new Promise(resolve => setTimeout(resolve, 90));
    return stripAnsi(stdout.frames.at(-1) ?? '');
  };

  const emit = (type: ActivityEventType, data: Record<string, unknown>): void => {
    activityStream.emit({ id: `evt-${type}`, type, timestamp: Date.now(), data } as never);
  };

  test('blinks from the start of the turn, before there is a request', async () => {
    expectBlinking(await lastFrame());
  });

  test('blinks while the request is out with no output yet', async () => {
    emit(ActivityEventType.MODEL_REQUEST_START, {});

    expectBlinking(await lastFrame());
  });

  test('switches to the spinner once real output arrives', async () => {
    emit(ActivityEventType.MODEL_REQUEST_START, {});
    await lastFrame();

    emit(ActivityEventType.ASSISTANT_CHUNK, { chunk: 'Hello' });

    expect(ARC_GLYPHS).toContain(indicatorOf(await lastFrame()));
  });

  test('keeps blinking for synthetic status events that carry no output', async () => {
    emit(ActivityEventType.MODEL_REQUEST_START, {});
    // The "Thinking..." indicator is emitted by the agent itself, not the model.
    emit(ActivityEventType.THOUGHT_CHUNK, { text: 'Thinking...', thinking: true });

    expectBlinking(await lastFrame());
  });

  test('returns to waiting-for-output when transport starts a replacement attempt', async () => {
    emit(ActivityEventType.MODEL_REQUEST_START, {});
    emit(ActivityEventType.ASSISTANT_CHUNK, { chunk: 'abandoned' });
    expect(ARC_GLYPHS).toContain(indicatorOf(await lastFrame()));

    emit(ActivityEventType.MODEL_STREAM_RESET, { reason: 'Stream timeout', attempt: 1 });

    expectBlinking(await lastFrame());
  });

  test('stops blinking when the request settles without output', async () => {
    emit(ActivityEventType.MODEL_REQUEST_START, {});
    await lastFrame();

    emit(ActivityEventType.MODEL_REQUEST_END, {});

    expect(ARC_GLYPHS).toContain(indicatorOf(await lastFrame()));
  });
});

describe('selected conversation work status', () => {
  test('separates foreground waits, nested child inference, independent inference, and completion', async () => {
    const stdout = new FakeStdout();
    const call = (toolName: string, args: Record<string, unknown> = {}, parentId?: string): ToolCallState => ({
      id: toolName,
      toolName,
      arguments: args,
      parentId,
      status: 'executing',
      startTime: 0,
    });
    const stream = new ActivityStream();
    const view = (calls: ToolCallState[], thinking = true, asked = false) => (
      <ConversationStatus
        asked={asked}
        source={frozenConversation({ ...EMPTY_CONVERSATION, isThinking: thinking, activeToolCalls: calls })}
        activityStream={stream}
      />
    );
    const instance = render(view([call('wait', { task_ids: ['agent-one'] }), call('read', {}, 'child-call')]), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const see = async (text: string) => vi.waitFor(() => expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain(text));
    try {
      await see('Waiting for agent');
      instance.rerender(view([call('read', {}, 'child-call')]));
      await see('Thinking');
      instance.rerender(view([call('agent')]));
      await see('Running tools');
      instance.rerender(view([{ ...call('ask-user-question'), status: 'awaiting_user' }]));
      await see('◌ Waiting for you');
      // The dialog says so itself.
      instance.rerender(view([{ ...call('ask-user-question'), status: 'awaiting_user' }], true, true));
      await vi.waitFor(() => expect(stripAnsi(stdout.frames.at(-1) ?? '')).not.toContain('Waiting for you'));
      instance.rerender(view([call('wait', { task_ids: ['shell-one'] })]));
      await see('Waiting');
      expect(stripAnsi(stdout.frames.at(-1) ?? '')).not.toContain('Waiting for agent');
      instance.rerender(view([]));
      await see('Thinking');
      const childStream = new ActivityStream('outer-delegation');
      instance.rerender(
        <ConversationStatus
          source={frozenConversation({
            ...EMPTY_CONVERSATION,
            isThinking: true,
            activeToolCalls: [call('wait', { task_ids: ['agent-grandchild'] }, 'outer-delegation')],
          })}
          activityStream={childStream}
        />
      );
      await see('Waiting for agent');
      instance.rerender(
        <ConversationStatus
          source={frozenConversation({
            ...EMPTY_CONVERSATION,
            isThinking: true,
            activeToolCalls: [call('wait', { task_ids: ['agent-descendant'] }, 'grandchild-delegation')],
          })}
          activityStream={childStream}
        />
      );
      await see('Thinking');
      instance.rerender(view([], false));
      await vi.waitFor(() => expect(stripAnsi(stdout.frames.at(-1) ?? '').trim()).toBe(''));
    } finally {
      instance.unmount();
    }
  });
});

describe('status owner identity', () => {
  test('shows the elapsed time and request phase of the owner in view', async () => {
    vi.useFakeTimers();
    const stdout = new FakeStdout();
    const first = new ActivityStream('first');
    const second = new ActivityStream('second');
    const sources = new Map([[first, conversationOn(first)]]);
    const view = (ownerId: string, activityStream: ActivityStream) => (
      <ConversationStatus ownerId={ownerId} source={sources.get(activityStream)!} activityStream={activityStream}/>
    );
    const instance = render(view('first', first), { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, patchConsole: false, exitOnCtrlC: false });
    try {
      await vi.advanceTimersByTimeAsync(50);
      first.emit({ id: 'chunk', type: ActivityEventType.ASSISTANT_CHUNK, timestamp: Date.now(), data: { chunk: 'text' } } as never);
      await vi.advanceTimersByTimeAsync(10050);
      let frame = stripAnsi(stdout.frames.at(-1) ?? '');
      expect(frame).toContain('10s');
      expect(ARC_GLYPHS).toContain(indicatorOf(frame));
      // Renders within the same owner preserve its clock.
      instance.rerender(view('first', first));
      await vi.advanceTimersByTimeAsync(50);
      expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('10s');
      sources.set(second, conversationOn(second));
      await vi.advanceTimersByTimeAsync(3000);
      instance.rerender(view('second', second));
      await vi.advanceTimersByTimeAsync(50);
      frame = stripAnsi(stdout.frames.at(-1) ?? '');
      // It went on before it was looked at.
      expect(frame).toContain('· 3s');
      expectBlinking(frame);
      first.emit({ id: 'old-output', type: ActivityEventType.ASSISTANT_CHUNK, timestamp: Date.now(), data: { chunk: 'old' } } as never);
      await vi.advanceTimersByTimeAsync(50);
      expectBlinking(stripAnsi(stdout.frames.at(-1) ?? ''));
      second.emit({ id: 'new-output', type: ActivityEventType.ASSISTANT_CHUNK, timestamp: Date.now(), data: { chunk: 'new' } } as never);
      await vi.advanceTimersByTimeAsync(500);
      expect(ARC_GLYPHS).toContain(indicatorOf(stripAnsi(stdout.frames.at(-1) ?? '')));
    } finally {
      instance.unmount();
      vi.useRealTimers();
    }
  });
});
