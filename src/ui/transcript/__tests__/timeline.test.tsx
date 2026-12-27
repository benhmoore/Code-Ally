import React from 'react';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityEventType as E, type ActivityEvent, type Message, type ToolCall, type ToolCallState } from '@shared/index.js';
import { Agent } from '../../../agent/Agent.js';
import { PermissionChoice, TrustManager } from '../../../agent/TrustManager.js';
import { DEFAULT_CONFIG } from '../../../config/defaults.js';
import { PermissionManager } from '../../../security/PermissionManager.js';
import { ActivityStream } from '../../../services/ActivityStream.js';
import { prepareConversationResume } from '../../../services/ConversationResume.js';
import { boundToolCalls } from '../../../services/conversationBounds.js';
import { reconstructToolCallsFromMessages } from '../../../services/conversationTools.js';
import { ConversationViewStore } from '../../../services/ConversationViewStore.js';
import { ServiceRegistry } from '../../../services/ServiceRegistry.js';
import { SessionManager } from '../../../services/SessionManager.js';
import { BashTool } from '../../../tools/BashTool.js';
import { GrepTool } from '../../../tools/GrepTool.js';
import { ReadTool } from '../../../tools/ReadTool.js';
import { ToolManager } from '../../../tools/ToolManager.js';
import { WriteTool } from '../../../tools/WriteTool.js';
import { ConversationView } from '../../components/ConversationView.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import { buildCallTree, buildTimeline, searchText, type Timeline } from '../timeline.js';
import { markRecord, mergeMarks, placedMarks } from '@utils/conversationMarks.js';
import { markText } from '../marks.js';

it('folds peer receipts on replay and live, keeping compact status and safe expanded detail', () => {
  const record = { id: 'a', peerId: 'peer-1', timestamp: 1, alias: 'API', text: '\x1b[31mSchema ready\nsecond line',
    direction: 'outgoing', status: 'queued' } as const;
  const sent = markRecord({ kind: 'peer', record }, 1);
  const received = markRecord({ kind: 'peer', record: { ...record, direction: 'incoming', status: 'accepted' } }, 2);
  const failed = markRecord({ kind: 'peer', record: { ...record, status: 'failed', error: 'offline' } }, 1);
  const live = mergeMarks(placedMarks([sent, received]), placedMarks([failed]));
  expect(placedMarks(JSON.parse(JSON.stringify([sent, received, failed, failed])))).toEqual(live);
  expect(live).toHaveLength(2);
  expect(markText(live[0]!, 24)).toMatch(/^↗ API .* · failed$/);
  expect(markText(live[1]!, 60)).toBe('↙ API · Schema ready second line');
  expect(markText(live[0]!)).toBe('↗ API (peer-1) · 1970-01-01T00:00:00.001Z · failed\nSchema ready\nsecond line\noffline');
});

const user = (content: string, timestamp: number, more: Partial<Message> = {}): Message => ({ role: 'user', content, timestamp, ...more });
const reply = (content: string, timestamp: number, more: Partial<Message> = {}): Message => ({ role: 'assistant', content, timestamp, ...more });
const thought = (start: number, end: number, timestamp = end): Message =>
  reply('', timestamp, { thinking: 'hidden', thinkingStartTime: start, thinkingEndTime: end });
const call = (id: string, startTime: number, more: Partial<ToolCallState> = {}): ToolCallState => ({
  id, toolName: 'bash', arguments: {}, status: 'success', startTime, endTime: startTime + 1, ...more,
});
const failed = (id: string, startTime: number): ToolCallState =>
  call(id, startTime, { status: 'error', error: 'Exit code 1', error_type: 'command_failed' });
const timeline = ({ calls = [], messages = [], ...more }: Partial<Omit<Timeline, 'calls'>> & { calls?: ToolCallState[] }) =>
  buildTimeline({ ...more, messages, calls: buildCallTree(calls) });
const keys = (options: Parameters<typeof timeline>[0]) => timeline(options).map(entry => entry.key);

describe('buildTimeline', () => {
  it('leaves waiting to the status line but keeps useful results and errors', () => {
    const agent = call('a', 1, { toolName: 'agent' });
    const wait = call('w', 2, { toolName: 'wait', arguments: { task_ids: ['agent-1'] } });
    const rows = (more: Partial<ToolCallState>) => orderedKeys({ calls: [agent, { ...wait, ...more }] });
    for (const status of ['pending', 'validating', 'scheduled', 'executing'] as const)
      expect(rows({ status })).toEqual(['call-a']);
    expect(rows({ result: { success: true, error: '', display_content: '' } })).toEqual(['call-a']);
    expect(rows({ output: '' })).toEqual(['call-a']);
    expect(rows({ output: 'Tests passed' })).toEqual(['call-a', 'call-w']);
    expect(rows({ status: 'error', error: 'Task missing' })).toEqual(['call-a', 'call-w']);
    expect(rows({ status: 'executing', expanded: true })).toEqual(['call-a', 'call-w']);
  });

  it('shows each settled shell output on its own command, including failures and repeated waits', () => {
    const bash = call('b', 1, { task: { id: 'shell-b', status: 'error', error: 'Exit code 1' } });
    const other = call('a', 2, { task: { id: 'shell-a', status: 'done' } });
    const wait = call('w', 3, { toolName: 'wait', arguments: { all: true },
      result: { success: true, error: '', display_content: '', _shellOutputs: [
        { id: 'shell-a', output: 'passed' }, { id: 'shell-b', output: 'typecheck failed' },
      ] } });
    const tree = buildCallTree([bash, other, wait, { ...wait, id: 'again' }]);
    expect(tree.map(node => [node.id, node.output])).toEqual([['b', 'typecheck failed'], ['a', 'passed']]);
    expect(bash.output).toBeUndefined();
    expect(buildCallTree([other, wait]).at(-1)).toMatchObject({ id: 'w', output: 'typecheck failed' });
  });

  it('keeps long output attached to the command when showing details', () => {
    const output = 'first line\n' + 'x'.repeat(100_000) + '\nlast line';
    const bash = call('b', 1, { task: { id: 'shell-1', status: 'done' }, expanded: true });
    const wait = call('w', 2, { toolName: 'wait', expanded: true, result: {
      success: true, error: '', display_content: '', content: 'model only',
      _shellOutputs: [{ id: 'shell-1', output }],
    } });
    const tree = buildCallTree(boundToolCalls([bash, wait]));
    expect(tree).toHaveLength(1);
    expect(tree[0]?.output).toMatch(/^first line.*content omitted.*last line$/s);
  });

  it('restores a completed shell wait from an older session but leaves timeouts and interruptions visible', () => {
    const shell = call('b', 1, { task: { id: 'shell-1', status: 'error' } });
    const wait = call('w', 2, { toolName: 'wait', arguments: { task_ids: ['shell-1'] } });
    const output = '[error] npm test (21s):\ncheck failed';
    expect(buildCallTree([shell, { ...wait, output: 'All tasks completed.\n\n' + output }]))
      .toMatchObject([{ id: 'b', output }]);
    for (const message of ['Timed out with 1 task still running.', 'Wait interrupted.']) {
      expect(orderedKeys({ calls: [shell, { ...wait, output: message }] })).toEqual(['call-b', 'call-w']);
    }
  });

  const orderedKeys = (options: Parameters<typeof timeline>[0]) => timeline(options)
    .flatMap(entry => entry.type === 'group' ? entry.group.calls.map(member => 'call-' + member.id) : entry.key);

  it('puts messages, calls and notices in the order they began', () => {
    expect(orderedKeys({
      messages: [user('Go', 1), reply('Done', 6)],
      calls: [failed('b', 4), call('a', 2, { toolName: 'agent' }), call('running', 5, { status: 'executing' })],
      statusMessages: [{ id: 'offline', timestamp: 3, message: 'Offline' }],
      marks: [{ kind: 'compaction', id: 'c', timestamp: 7 }, { kind: 'rewind', id: 'r', timestamp: 8 }],
    })).toEqual(['message-1', 'call-a', 'notice-offline', 'call-b', 'call-running', 'message-6', 'mark-c', 'mark-r']);
  });

  it('keeps the entry of a message as it is while calls change, so that it is not drawn again', () => {
    const messages = [user('Go', 1), reply('Looking', 3, { thinkingStartTime: 1, thinkingEndTime: 2 })];
    const messagesOf = (calls: ToolCallState[]) =>
      timeline({ messages, calls }).flatMap(entry => entry.type === 'message' ? [entry.message] : []);
    const before = messagesOf([call('a', 4)]);
    const after = messagesOf([call('a', 4), call('b', 5)]);
    expect(after).toHaveLength(2);
    after.forEach((message, index) => expect(message).toBe(before[index]));
  });

  it('begins the conversation of an agent with what it was asked, and a later run below the earlier ones', () => {
    const run = { id: 'one', subject: 'Review it', instruction: 'Look at **a.ts**', status: 'running' as const, startTime: 5, endTime: null };
    const [first] = timeline({ run });
    expect(first).toMatchObject({ type: 'agent', key: 'agent-one' });
    expect(searchText(first!)).toBe('Review it\nLook at **a.ts**');
    expect(keys({ run, messages: [reply('Earlier', 2), reply('Now', 6)], calls: [call('a', 5)] }))
      .toEqual(['message-2', 'agent-one', 'call-a', 'message-6']);
  });

  it('leaves out what is for the model or shown in another place', () => {
    expect(timeline({
      messages: [
        user('<system-reminder>internal</system-reminder>', 1, { metadata: { ephemeral: true } }),
        user('Look at the tests', 2, { metadata: { isInterjection: true, parentId: 'agent-1' } }),
        reply('', 3, { tool_calls: [{ id: 'a', type: 'function', function: { name: 'bash', arguments: {} } }] }),
      ],
      calls: [call('hidden', 4, { visibleInChat: false })],
    })).toEqual([]);
  });

  it('tells of a rejected edit when the turn ends, unless the file was edited after all', () => {
    const edit = (id: string, startTime: number, file_path?: string, more: Partial<ToolCallState> = {}) =>
      call(id, startTime, { toolName: 'write', arguments: { file_path }, ...more });
    const rejection = { status: 'error', error: 'Unread lines', error_type: 'validation_error' } as const;
    const calls = [edit('a', 2, 'a.ts', rejection), edit('b', 3, 'b.ts', rejection), edit('nameless', 4, undefined, rejection), edit('a-again', 5, 'a.ts')];
    const messages = [user('Go', 1)];
    expect(orderedKeys({ messages, calls })).toEqual(['message-1', 'call-b', 'call-a-again']);
    expect(keys({ messages, calls: calls.slice(0, 1) })).toEqual(['message-1', 'call-a']);
    // The agent may still correct it.
    expect(keys({ messages, calls: calls.slice(0, 1), turnRunning: true })).toEqual(['message-1']);
    // An edit in a later turn is about something else.
    expect(keys({ messages: [...messages, user('Again', 4)], calls: [calls[0]!, calls[3]!] })).toEqual(['message-1', 'call-a', 'message-4', 'call-a-again']);
    expect(keys({ messages, calls, expanded: true })).toHaveLength(5);
  });

  it('keeps a call where it began, whatever comes after it and whatever becomes of it', () => {
    const others = [call('read', 1, { toolName: 'read', status: 'error' }), failed('b', 3)];
    const states = (['pending', 'awaiting_user', 'scheduled', 'executing', 'success', 'denied'] as const)
      .map(status => orderedKeys({ calls: [...others, call('slow', 2, { status })], turnRunning: true }));
    expect(new Set(states.map(String))).toEqual(new Set(['call-read,call-slow,call-b']));
  });

  it('shows a steering message where it was sent, without starting a new turn', () => {
    const entries = timeline({
      messages: [user('Go', 1), user('Shorter', 5, { metadata: { isInterjection: true } }), reply('Done', 9)],
      calls: [failed('a', 2), call('b', 7)],
    });
    expect(entries.map(entry => entry.type)).toEqual(['message', 'call', 'message', 'call', 'message']);
  });

  it('stands a transparent wrapper aside for the calls it made', () => {
    expect(keys({ calls: [
      call('wrapper', 1, { toolName: 'batch', isTransparent: true }),
      call('inner', 2, { toolName: 'agent', parentId: 'wrapper' }),
    ] })).toEqual(['call-inner']);
  });

  it('tells reasoning around routine calls once, in front of them and without the idle time', () => {
    const entries = timeline({
      messages: [user('Go', 1), thought(1000, 3000, 3), thought(1000, 3000, 5), thought(8000, 9000, 7), reply('Done', 8)],
      calls: [call('a', 2), call('b', 4), call('c', 6)],
    });
    expect(entries.map(entry => entry.type)).toEqual(['message', 'thought', 'group', 'message']);
    expect(entries[1]).toMatchObject({ message: { thinkingStartTime: 1000, thinkingEndTime: 4000 } });
  });

  it('keeps every thought where it was when the reasoning is shown', () => {
    expect(timeline({
      messages: [thought(1, 3), thought(5, 6)], calls: [call('a', 4), call('b', 7)], config: { show_thinking_in_chat: true },
    }).map(entry => entry.type)).toEqual(['thought', 'call', 'thought', 'call']);
  });

  it('folds nonzero exits immediately, including the final command of a turn', () => {
    const turn = { messages: [user('Go', 1)], calls: [call('a', 2), failed('b', 4), call('c', 6), failed('d', 8)] };
    for (const turnRunning of [true, false]) {
      expect(timeline({ ...turn, turnRunning })).toMatchObject([{}, {
        type: 'group', key: 'call-a', group: { text: 'Ran 4 commands (2 failed)' },
      }]);
    }
    expect(keys({ ...turn, expanded: true })).toEqual(['message-1', 'call-a', 'call-b', 'call-c', 'call-d']);
  });

  it('folds activity through arrivals and hidden reasoning until the next reply', () => {
    const options = {
      calls: [call('a', 1), call('b', 5, { toolName: 'format', arguments: { file_paths: ['a.ts', 'b.ts'] } }),
        call('c', 6, { toolName: 'future-tool' }), call('d', 8)],
      marks: placedMarks([markRecord({ kind: 'arrival', from: 'message', subject: 'Browser verification' }, 2)]),
      messages: [thought(3, 4), reply('Done', 7)],
    };
    const entries = timeline(options);
    expect(entries.map(entry => entry.type)).toEqual(['thought', 'group', 'message', 'call']);
    expect(entries[1]).toMatchObject({ open: false, group: {
      text: 'Ran 1 command, formatted 2 files, made 1 tool call, received 1 message',
      items: [{ type: 'call' }, { type: 'mark' }, { type: 'call' }, { type: 'call' }],
    } });
    expect(searchText(entries[1]!)).toContain('Browser verification');
    expect(timeline({ ...options, expanded: true }).map(entry => entry.type))
      .toEqual(['thought', 'call', 'mark', 'call', 'call', 'message', 'call']);
  });

  it('gives a group the key and the place of its first call', () => {
    const [alone] = timeline({ calls: [call('a', 1)] });
    const [joined] = timeline({ calls: [call('a', 1), call('b', 2)] });
    expect(joined).toMatchObject({ key: alone!.key, type: 'group', open: false, timestamp: 1 });
  });

  it('opens a group for the user and for an open call that joined it', () => {
    const calls = [call('a', 1), call('b', 2)];
    expect(timeline({ calls, openGroups: new Set(['a']) })).toMatchObject([{ open: true }]);
    expect(timeline({ calls: [{ ...calls[0]!, expanded: true }, calls[1]!] })).toMatchObject([{ open: true }]);
  });

  it('groups nothing when everything is shown', () => {
    const calls = [call('a', 1), call('b', 2)];
    expect(keys({ calls, expanded: true })).toEqual(['call-a', 'call-b']);
    expect(keys({ calls, config: { show_full_tool_output: true } })).toEqual(['call-a', 'call-b']);
  });

  it('has one row for the routine calls of a running batch, where the first of them began', () => {
    const calls = [call('a', 1), failed('b', 2), call('c', 3, { status: 'executing' })];
    expect(keys({ calls, turnRunning: true, batch: { id: 'batch', calls } })).toEqual(['batch']);
  });

  it('gives entries that would share a key different ones', () => {
    expect(keys({ messages: [user('One', 1), user('Two', 1)] })).toEqual(['message-1', 'message-1-1']);
  });

  it('is found by any member of a group', () => {
    const [entry] = timeline({ calls: [
      call('a', 1, { arguments: { command: 'npm test' } }), call('b', 2, { toolName: 'read', arguments: { file_path: 'src/app.ts' }, target: 'app.ts' }),
    ] });
    expect(searchText(entry!)).toContain('npm test');
    expect(searchText(entry!)).toContain('app.ts');
  });
});

describe('a resumed conversation', () => {
  let directory: string;
  let sessions: SessionManager;
  const registry = ServiceRegistry.getInstance();
  const home = process.cwd();

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'ally-timeline-')));
    process.chdir(directory);
    sessions = new SessionManager({ sessionsDir: join(directory, 'sessions') });
    await sessions.initialize();
    registry.registerInstance('session_manager', sessions);
  });
  afterEach(async () => {
    process.chdir(home);
    await sessions.cleanup();
    for (const name of ['session_manager', 'tool_manager']) registry['_services'].delete(name);
    await rm(directory, { recursive: true, force: true });
  });

  it('has the entries that a replay of its events gives, and draws them the same', async () => {
    await writeFile('notes.txt', 'one\ntwo\nthree\n');
    const stream = new ActivityStream();
    const events: ActivityEvent[] = [];
    stream.subscribe('*', event => events.push(structuredClone(event)));
    const trust = new TrustManager('manual', stream);
    stream.subscribe(E.PERMISSION_REQUEST, event => queueMicrotask(() => stream.emit({
      id: `answer-${event.id}`, type: E.PERMISSION_RESPONSE, timestamp: Date.now(),
      data: { requestId: event.data.requestId, choice: JSON.stringify(event.data).includes('refused') ? PermissionChoice.DENY : PermissionChoice.ALLOW },
    })));
    const tools = new ToolManager([new BashTool(stream), new GrepTool(stream), new ReadTool(stream), new WriteTool(stream)]);
    registry.registerInstance('tool_manager', tools);

    const request = (id: string, name: string, args: Record<string, unknown>): ToolCall =>
      ({ id, type: 'function', function: { name, arguments: args } });
    const replies: { thinking?: string; content?: string; tool_calls?: ToolCall[] }[] = [
      { thinking: 'Look first', tool_calls: [
        request('read', 'read', { file_path: 'notes.txt', description: 'Check the notes' }),
        request('grep', 'grep', { pattern: 'two', path: '.' }),
      ] },
      { tool_calls: [request('fails', 'bash', { command: 'echo broken >&2; exit 3', description: 'Run the checks' })] },
      { thinking: 'Recover', content: 'The checks fail.', tool_calls: [
        request('write', 'write', { file_path: 'fixed.txt', content: 'a\nb\n' }),
        request('refused', 'bash', { command: 'touch refused', description: 'Leave a mark' }),
      ] },
      { thinking: 'Sum up', content: 'All **done**.' },
    ];
    const emit = (type: E, data: Record<string, unknown>) =>
      stream.emit({ id: `stream-${events.length}`, type, timestamp: Date.now(), data });
    const model = {
      modelName: 'fixture',
      send: vi.fn(async () => {
        const { thinking, content = '', tool_calls } = replies.shift() ?? { content: 'Nothing left.' };
        if (thinking) {
          emit(E.THOUGHT_CHUNK, { chunk: thinking });
          await new Promise(resolve => setTimeout(resolve, 20));
          emit(E.THOUGHT_COMPLETE, { thinking });
        }
        if (content) emit(E.ASSISTANT_CHUNK, { chunk: content });
        return { role: 'assistant', content, thinking, tool_calls };
      }),
    };
    const config = { ...DEFAULT_CONFIG, model: 'fixture' };
    const agent = new Agent(model as never, tools, stream, { config }, undefined, new PermissionManager(trust));
    await agent.sendMessage('Fix the notes');
    // Approved, and stopped by the user after it had begun.
    replies.push({ tool_calls: [request('stopped', 'bash', { command: 'echo begun; sleep 30', description: 'Wait for it' })] });
    stream.subscribe(E.TOOL_OUTPUT_CHUNK, event => { if (event.id === 'stopped') agent.interrupt({ kind: 'user_cancel' }); });
    await agent.sendMessage('Now wait');
    await agent.cleanup();
    trust.cleanup();
    await sessions.forceSave();

    const reconstruct = (messages: Message[]) => reconstructToolCallsFromMessages(messages, registry);
    const replayed = new ActivityStream();
    const recorded: Message[] = [];
    replayed.subscribe(E.CONVERSATION_MESSAGE_ADDED, event => recorded.push(event.data.message));
    const live = new ConversationViewStore(replayed, () => recorded, reconstruct);
    for (const event of events) replayed.emit(event);
    const saved = await sessions.getSessionData(sessions.getCurrentSession()!);
    const resumed = new ConversationViewStore(new ActivityStream(), () => prepareConversationResume(saved).state.transcript, reconstruct);

    const entriesOf = (store: ConversationViewStore, expanded: boolean) => {
      const { messages, activeToolCalls, marks } = store.getSnapshot();
      return timeline({ messages, calls: activeToolCalls, marks, expanded }).map(({ key, type, timestamp }) => ({ key, type, timestamp }));
    };
    const drawn = (store: ConversationViewStore, columns: number, expandTools: boolean) => {
      const { messages, activeToolCalls, marks } = store.getSnapshot();
      return renderToString(
        <TerminalContext.Provider value={deriveWidths(columns, 200)}>
          <ConversationView messages={messages} activeToolCalls={activeToolCalls} marks={marks} transcriptViewKey={0} expandTools={expandTools}/>
        </TerminalContext.Provider>, { columns });
    };
    expect(entriesOf(resumed, false).map(entry => entry.type)).toEqual(['message', 'thought', 'group', 'message', 'thought', 'group', 'message', 'message', 'call', 'mark']);
    expect(drawn(resumed, 100, true)).toContain('begun');
    for (const expanded of [false, true]) {
      expect(entriesOf(resumed, expanded)).toEqual(entriesOf(live, expanded));
      for (const columns of [100, 44]) expect(drawn(resumed, columns, expanded)).toBe(drawn(live, columns, expanded));
    }
    live.close();
    resumed.close();
  });
});
