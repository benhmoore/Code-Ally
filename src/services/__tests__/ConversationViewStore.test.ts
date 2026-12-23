import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '../ActivityStream.js';
import { ConversationViewStore } from '../ConversationViewStore.js';
import { reconstructToolCallsFromMessages } from '../conversationTools.js';
import { ActivityEventType as E, type Message } from '../../types/index.js';
import { deferredResultContent } from '../../agent/deferredResults.js';

const stores: ConversationViewStore[] = [];
afterEach(() => { stores.splice(0).forEach(store => store.close()); vi.useRealTimers(); });

function setup(parentId?: string) {
  const stream = new ActivityStream(parentId);
  const messages: Message[] = [];
  const store = new ConversationViewStore(stream, () => messages, items => reconstructToolCallsFromMessages(items, { get: () => null }));
  stores.push(store);
  const emit = (type: E, data: Record<string, unknown> = {}, id = 'event', parent?: string) =>
    stream.emit({ type, id, data, timestamp: Date.now(), parentId: parent });
  return { stream, messages, store, emit };
}

describe.each([undefined, 'child'])('conversation projection (%s)', parent => {
  it('keeps the MCP summary for large live results and opens details on the first toggle', () => {
    const { store, emit } = setup(parent);
    const mcp = { label: 'Example / Search', summary: '1 result' };
    emit(E.TOOL_CALL_START, { toolName: 'mcp-example-search', arguments: {} }, 'a');
    emit(E.TOOL_CALL_END, { success: true, result: {
      success: true, content: 'x'.repeat(80000), display_content: mcp.summary, _mcp: mcp,
    } }, 'a');
    expect(store.getSnapshot().activeToolCalls[0]).toMatchObject({ mcp, status: 'success' });
    store.toggleToolCallExpanded('a');
    expect(store.getSnapshot().activeToolCalls[0]?.expanded).toBe(true);
  });

  it('shows a running call as waiting while it asks the user, but never one that has ended', () => {
    const { store, emit } = setup(parent);
    const status = () => store.getSnapshot().activeToolCalls[0]?.status;
    emit(E.TOOL_CALL_START, { toolName: 'ask-user-question', arguments: {} }, 'a');
    emit(E.TOOL_EXECUTION_START, {}, 'a');
    emit(E.TOOL_AWAITING_USER, { awaiting: true }, 'a');
    expect(status()).toBe('awaiting_user');
    emit(E.TOOL_AWAITING_USER, { awaiting: false }, 'a');
    expect(status()).toBe('executing');
    emit(E.TOOL_CALL_END, { success: true, result: { success: true, content: 'Blue' } }, 'a');
    emit(E.TOOL_AWAITING_USER, { awaiting: true }, 'a');
    expect(status()).toBe('success');
  });

  it('keeps a receipt live until execution and replays the deferred result in place', () => {
    const { store, messages, emit } = setup(parent);
    const call = () => store.getSnapshot().activeToolCalls[0];
    messages.push({ role: 'assistant', content: '', tool_calls: [
      { id: 'a', type: 'function', function: { name: 'write', arguments: {} } },
    ] }, { role: 'tool', tool_call_id: 'a', content: '', metadata: {
      tool_result: { a: { error: 'Awaiting user approval.', error_type: 'permission_pending' } },
    } });
    for (const message of messages) emit(E.CONVERSATION_MESSAGE_ADDED, { message });
    expect(call()).toMatchObject({ status: 'awaiting_user', error: undefined, endTime: undefined });
    emit(E.TOOL_EXECUTION_START, {}, 'a');
    store.refresh();
    expect(call()?.status).toBe('executing');
    messages.push({ role: 'user', content: 'wire payload', metadata: {
      backgroundTaskResult: true, tool_status: { a: 'success' }, tool_result: { a: { content: 'done' } },
    } });
    emit(E.CONVERSATION_MESSAGE_ADDED, { message: messages.at(-1) });
    expect(call()).toMatchObject({ status: 'success', output: 'done' });
    expect(store.getSnapshot().messages.map(message => message.content)).not.toContain('wire payload');
    store.refresh(true);
    expect(store.getSnapshot().messages.map(message => message.content)).not.toContain('wire payload');
    expect(messages.at(-1)?.content).toBe('wire payload');
    expect(call()).toMatchObject({ status: 'success', output: 'done' });
    expect(store.getSnapshot().activeToolCalls).toHaveLength(1);
    messages.pop();
    store.refresh(true);
    expect(call()?.status).toBe('cancelled');
  });

  it('tells that a call is approved before it gets its turn', () => {
    const { store, messages, emit } = setup(parent);
    const calls = ['a', 'b'].map(id => ({ id, type: 'function' as const, function: { name: 'write', arguments: {} } }));
    messages.push({ id: 'request', role: 'assistant', content: '', tool_calls: calls }, ...calls.map(({ id }): Message => ({
      id: `receipt-${id}`, role: 'tool', tool_call_id: id, content: '',
      metadata: { tool_result: { [id]: { error: 'Awaiting user approval.', error_type: 'permission_pending' } } },
    })));
    for (const message of messages) emit(E.CONVERSATION_MESSAGE_ADDED, { message });
    const statuses = () => store.getSnapshot().activeToolCalls.map(call => call.status);
    expect(statuses()).toEqual(['awaiting_user', 'awaiting_user']);
    emit(E.TOOL_APPROVED, {}, 'a');
    expect(statuses()).toEqual(['scheduled', 'awaiting_user']);
    store.refresh();
    expect(statuses()).toEqual(['scheduled', 'awaiting_user']);
    emit(E.TOOL_EXECUTION_START, {}, 'a');
    expect(store.getSnapshot().activeToolCalls.map(call => call.approvedByUser)).toEqual([true, undefined]);
  });

  it('reads the same live and resumed when a turn ends while it waits for the user', () => {
    const { store, messages, emit } = setup(parent);
    messages.push({ id: 'request', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'a', type: 'function', function: { name: 'write', arguments: {} } }] },
    { id: 'receipt', role: 'tool', tool_call_id: 'a', content: '', timestamp: 2,
      metadata: { tool_result: { a: { error: 'Awaiting user approval.', error_type: 'permission_pending' } } } });
    for (const message of messages) emit(E.CONVERSATION_MESSAGE_ADDED, { message });
    emit(E.TOOL_CALL_END, { success: false, error: 'Permission request interrupted',
      result: { success: false, error: 'Permission request interrupted', error_type: 'interrupted' } }, 'a');
    const shown = () => store.getSnapshot().activeToolCalls.map(({ status, error, error_type }) => ({ status, error, error_type }));
    const live = shown();
    expect(live).toEqual([{ status: 'cancelled', error: 'Permission request interrupted', error_type: 'interrupted' }]);
    store.refresh(true);
    expect(shown()).toEqual(live);
  });

  it('keeps deferred wire output and read reminders out of chat and tool annotations on append and restore', () => {
    const { store, messages, emit } = setup(parent);
    const reminder = '<system-reminder>Your read evidence was updated through this edit; other agents must re-read the changed file.</system-reminder>';
    const content = deferredResultContent('apply-patch', 'a', `Updated registry.ts\n\n${reminder}`);
    messages.push(
      { role: 'assistant', content: '', tool_calls: [
        { id: 'a', type: 'function', function: { name: 'apply-patch', arguments: {} } },
      ] },
      { role: 'user', content, metadata: { isInterjection: true, parentId: 'a', tool_status: { a: 'success' } } },
      { role: 'user', content: reminder, metadata: { ephemeral: true } },
      { role: 'user', content, metadata: { backgroundTaskResult: true,
        tool_result: { a: { content: 'Updated registry.ts' } }, tool_status: { a: 'success' } } },
      { role: 'user', content: reminder },
      { role: 'user', content },
    );
    for (const message of messages) emit(E.CONVERSATION_MESSAGE_ADDED, { message });
    const check = () => {
      expect(store.getSnapshot().messages.map(message => message.content).filter(Boolean)).toEqual([reminder, content]);
      expect(store.getSnapshot().activeToolCalls[0]?.interjections).toBeUndefined();
      expect(store.getSnapshot().activeToolCalls[0]?.output).toBe('Updated registry.ts');
    };
    check();
    store.refresh(true);
    check();
    expect(messages[1]?.content).toBe(content);
  });

  it('keeps parent chat free of agent deliveries on append and restore', () => {
    const { store, messages, emit } = setup(parent);
    const report = '[Agent reviewer] Findings';
    messages.push(
      { role: 'user', content: report },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'a', type: 'function', function: { name: 'agent', arguments: {} } },
      ] },
      { role: 'user', content: report, metadata: { source: 'agent' } },
      { role: 'user', content: 'private delivery', metadata: {
        agentMessage: { messageId: 'result:agent-1', sender: 'reviewer' }, parentId: 'a', isInterjection: true,
      } },
      { role: 'assistant', content: 'Final answer' },
    );
    for (const message of messages) emit(E.CONVERSATION_MESSAGE_ADDED, { message });
    const check = () => {
      expect(store.getSnapshot().messages.map(message => message.content).filter(Boolean)).toEqual([report, 'Final answer']);
      expect(store.getSnapshot().activeToolCalls[0]?.interjections).toBeUndefined();
    };
    check();
    store.refresh(true);
    check();
    expect(messages).toHaveLength(5);
  });

  it('owns one exact inline permission audit per call across re-entry and persisted restore', () => {
    const { store, messages, emit } = setup(parent);
    emit(E.TOOL_CALL_START, { toolName: 'read', arguments: {} }, 'first');
    emit(E.TOOL_CALL_START, { toolName: 'read', arguments: {} }, 'second');
    const decision = { toolName: 'read', verdict: 'ask', reason: 'Authorization unclear', source: 'reviewer', reviewerModel: 'decision:4b', timestamp: 100 };
    emit(E.TOOL_PERMISSION_DECISION, { decision }, 'second');
    emit(E.TOOL_PERMISSION_DECISION, { decision }, 'second');
    const unsubscribe = store.subscribe(() => {});
    unsubscribe();
    expect(store.getSnapshot().activeToolCalls.find(call => call.id === 'first')?.permissionDecision).toBeUndefined();
    expect(store.getSnapshot().activeToolCalls.find(call => call.id === 'second')?.permissionDecision).toEqual(decision);
    expect(store.getSnapshot().activeToolCalls).toHaveLength(2);
    messages.push({ id: 'assistant', role: 'assistant', content: '', tool_calls: [
      { id: 'second', type: 'function', function: { name: 'read', arguments: {} } },
    ] }, { id: 'result', role: 'tool', tool_call_id: 'second', content: 'ok', metadata: {
      tool_permission: { second: decision as any },
    } });
    store.refresh(true);
    expect(store.getSnapshot().activeToolCalls).toHaveLength(1);
    expect(store.getSnapshot().activeToolCalls[0]?.permissionDecision).toEqual(decision);
  });

  it('owns nested interjections and acknowledgments across subscriptions and transcript refresh', () => {
    const { store, messages, stream, emit } = setup(parent);
    emit(E.TOOL_CALL_START, { toolName: 'agent', arguments: {} }, 'tool');
    const event = { id: 'direction-event', type: E.USER_INTERJECTION, parentId: 'tool', timestamp: 100,
      data: { message: 'Preserve the public API.' } };
    stream.emit(event);
    stream.emit(event);
    const unsubscribe = store.subscribe(() => {});
    unsubscribe();
    stream.emit({ id: 'ack', type: E.INTERJECTION_ACKNOWLEDGMENT, parentId: 'tool', timestamp: 101,
      data: { acknowledgment: 'I will preserve it.' } });
    stream.emit({ id: 'ack', type: E.INTERJECTION_ACKNOWLEDGMENT, parentId: 'tool', timestamp: 101,
      data: { acknowledgment: 'I will preserve it.' } });
    messages.push({ id: 'assistant', role: 'assistant', content: '', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'agent', arguments: {} } }] });
    messages.push({ id: 'direction-message', role: 'user', content: 'Preserve the public API.', timestamp: 100,
      metadata: { isInterjection: true, parentId: 'tool' } });
    store.refresh();
    expect(store.getSnapshot().activeToolCalls[0]?.interjections).toHaveLength(1);
    expect(store.getSnapshot().activeToolCalls[0]?.acknowledgments).toEqual([{ id: 'ack', message: 'I will preserve it.', timestamp: 101 }]);
    store.refresh(true);
    expect(store.getSnapshot().activeToolCalls[0]?.interjections).toEqual([{ id: 'direction-message', message: 'Preserve the public API.', timestamp: 100 }]);
    expect(store.getSnapshot().activeToolCalls[0]?.acknowledgments).toBeUndefined();
  });

  it('projects a persisted nested interjection append without rebuilding the complete transcript', () => {
    const { store, emit } = setup(parent);
    emit(E.TOOL_CALL_START, { toolName: 'agent', arguments: {} }, 'tool');
    emit(E.CONVERSATION_MESSAGE_ADDED, { message: { id: 'direction', role: 'user', content: 'Submitted text plus hook', timestamp: 100,
      metadata: { isInterjection: true, parentId: 'tool', submittedContent: 'Submitted text' } } });
    expect(store.getSnapshot().activeToolCalls[0]?.interjections).toEqual([{ id: 'direction', message: 'Submitted text', timestamp: 100 }]);
  });

  it('retains live output before subscription and across unsubscribe/re-entry', () => {
    const { store, emit } = setup(parent);
    emit(E.ASSISTANT_CHUNK, { chunk: 'first' });
    expect(store.getSnapshot().streamingContent).toBe('first');
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    emit(E.ASSISTANT_CHUNK, { chunk: ' second' });
    expect(store.getSnapshot().streamingContent).toBe('first second');
    emit(E.MODEL_STREAM_RESET);
    expect(store.getSnapshot().streamingContent).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });

  it('keeps cumulative tool output, display flags and diffs through durable completion', () => {
    const { store, messages, emit } = setup(parent);
    emit(E.TOOL_CALL_START, { toolName: 'read', arguments: {} }, 'tool');
    emit(E.TOOL_EXECUTION_START, {}, 'tool');
    emit(E.TOOL_OUTPUT_CHUNK, { chunk: 'first' }, 'tool');
    emit(E.TOOL_OUTPUT_CHUNK, { chunk: ' second' }, 'tool');
    emit(E.DIFF_PREVIEW, { oldContent: 'old', newContent: 'new', filePath: 'file', operationType: 'edit' }, 'tool');
    expect(store.getSnapshot().activeToolCalls[0]).toMatchObject({ status: 'executing', output: 'first second' });
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'read', arguments: {} } }] });
    messages.push({ role: 'tool', tool_call_id: 'tool', content: 'wire content', timestamp: 20, metadata: { tool_result: { tool: { content: 'finished' } } } });
    emit(E.CONVERSATION_MESSAGE_ADDED, { message: messages.at(-1) });
    expect(store.getSnapshot().activeToolCalls[0]).toMatchObject({ status: 'success', output: 'finished', diffPreview: { newContent: 'new' } });
    emit(E.AGENT_END, { isDelegatedAgent: !!parent });
    expect(store.getSnapshot().activeToolCalls[0]?.status).toBe('success');
  });

  it('retains presentation messages on append, and replaces them on rewind/resume', () => {
    const { store, messages, emit } = setup(parent);
    store.addDisplayMessage({ id: 'notice', role: 'assistant', content: 'notice', timestamp: 1 });
    messages.push({ id: 'user', role: 'user', content: 'hello', timestamp: 2 });
    emit(E.CONVERSATION_MESSAGE_ADDED, { message: messages[0] });
    emit(E.CONVERSATION_MESSAGE_ADDED, { message: messages[0] });
    expect(store.getSnapshot().messages.map(message => message.content)).toEqual(['notice', 'hello']);
    store.refresh(true);
    expect(store.getSnapshot().messages.map(message => message.content)).toEqual(['hello']);
  });

  it('keeps user expansion choices through streamed and reconstructed tool updates', () => {
    const { store, messages, emit } = setup(parent);
    emit(E.TOOL_CALL_START, { toolName: 'read', arguments: {}, collapsed: true }, 'tool');
    store.toggleToolCallExpanded('tool');
    emit(E.TOOL_OUTPUT_CHUNK, { chunk: 'live output' }, 'tool');
    expect(store.getSnapshot().activeToolCalls[0]?.expanded).toBe(true);
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'read', arguments: {} } }] });
    messages.push({ role: 'tool', tool_call_id: 'tool', content: 'finished' });
    store.refresh();
    expect(store.getSnapshot().activeToolCalls[0]?.expanded).toBe(true);
    store.toggleToolCallExpanded('tool');
    expect(store.getSnapshot().activeToolCalls[0]?.expanded).toBe(false);
    store.toggleToolCallExpanded('missing');
    expect(store.getSnapshot().activeToolCalls).toHaveLength(1);
  });

  it('replaces transient progress without retaining it alongside actionable failures', () => {
    const { store, emit } = setup(parent);
    emit(E.AGENT_START);
    emit(E.STATUS_MESSAGE, { message: 'Inspecting image', transient: 'vision' });
    expect(store.getSnapshot().progress?.message).toBe('Inspecting image');
    emit(E.MODEL_REQUEST_START);
    expect(store.getSnapshot().progress).toBeUndefined();
    for (const attempt of [1, 2]) emit(E.STATUS_MESSAGE, { message: 'Retry ' + attempt, transient: 'retry' });
    expect(store.getSnapshot().progress?.message).toBe('Retry 2');
    emit(E.ASSISTANT_CHUNK, { chunk: 'ok' });
    expect(store.getSnapshot().progress).toBeUndefined();
    emit(E.STATUS_MESSAGE, { message: 'Retry 3', transient: 'retry' });
    emit(E.MODEL_REQUEST_END);
    emit(E.STATUS_MESSAGE, { message: 'Connection unavailable', severity: 'error' });
    expect(store.getSnapshot().progress).toBeUndefined();
    expect(store.getSnapshot().statusMessages).toMatchObject([{ message: 'Connection unavailable' }]);
  });

  it('announces route transitions once and clears the active fallback after the turn', () => {
    const { stream, store, emit } = setup(parent);
    const notices: string[] = [];
    stream.subscribe(E.STATUS_MESSAGE, ({ data }) => { if (data.transient === true) notices.push(data.message); });
    emit(E.AGENT_START);
    const backup = { connection: 'backup', model: 'test', fallback: true };
    const primary = { connection: 'preferred', model: 'test', fallback: false };
    emit(E.STATUS_MESSAGE, { route: primary, message: 'Primary' });
    expect(notices).toEqual([]);
    emit(E.STATUS_MESSAGE, { route: backup, message: 'Backup' });
    emit(E.STATUS_MESSAGE, { route: backup, message: 'Backup' });
    expect(store.getSnapshot().fallback?.connection).toBe('backup');
    expect(notices).toEqual(['Backup']);
    emit(E.STATUS_MESSAGE, { route: primary, message: 'Primary' });
    expect(store.getSnapshot().fallback).toBeUndefined();
    expect(notices).toEqual(['Backup', 'Primary']);
    emit(E.STATUS_MESSAGE, { route: backup, message: 'Backup' });
    emit(E.AGENT_END);
    expect(store.getSnapshot().fallback).toBeUndefined();
    expect(store.getSnapshot().statusMessages).toEqual([]);
  });

  it('leaves confirmations to the footer', () => {
    const { store, emit } = setup(parent);
    emit(E.STATUS_MESSAGE, { message: 'Saved', transient: true });
    expect(store.getSnapshot().statusMessages).toEqual([]);
  });

  it('owns status, token usage, and compaction transitions without a frontend reducer', () => {
    const { store, emit } = setup(parent);
    store.setContextUsage(42);
    emit(E.STATUS_MESSAGE, { message: 'retry one' }, 'retry');
    emit(E.STATUS_MESSAGE, { message: 'retry two' }, 'retry');
    emit(E.COMPACTION_START);
    expect(store.getSnapshot()).toMatchObject({ contextUsage: 42, isCompacting: true });
    emit(E.COMPACTION_COMPLETE, { oldContextUsage: 42, newContextUsage: 10, threshold: 80 });
    expect(store.getSnapshot()).toMatchObject({ contextUsage: 10, isCompacting: false,
      statusMessages: [{ id: 'retry', message: 'retry two' }],
    });
    emit(E.COMPACTION_START);
    emit(E.COMPACTION_COMPLETE, { error: true });
    expect(store.getSnapshot().isCompacting).toBe(false);
  });

  it('never declares a call successful without a result and settles missing outcomes at turn end', () => {
    const { store, messages, emit } = setup(parent);
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'lost', type: 'function', function: { name: 'read', arguments: {} } }] });
    store.refresh();
    expect(store.getSnapshot().activeToolCalls[0]?.status).toBe('pending');
    emit(E.AGENT_END, { interrupted: true, isDelegatedAgent: !!parent });
    expect(store.getSnapshot().activeToolCalls[0]?.status).toBe('cancelled');
  });
});

it('does not let delegated lifecycle events end the primary conversation', () => {
  const { store, emit } = setup();
  emit(E.AGENT_START);
  emit(E.AGENT_END, { isDelegatedAgent: true });
  expect(store.getSnapshot().isThinking).toBe(true);
});

it('releases stream subscriptions and pending notifications on close', () => {
  vi.useFakeTimers();
  const { store, stream, emit } = setup();
  emit(E.ASSISTANT_CHUNK, { chunk: 'retained' });
  store.close();
  expect(stream.getListenerCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  emit(E.ASSISTANT_CHUNK, { chunk: 'ignored' });
  expect(store.getSnapshot().streamingContent).toBe('retained');
});

it('binds lifecycle to the owner even when an unscoped background completion omits its kind', () => {
  const stream = new ActivityStream();
  const store = new ConversationViewStore(stream, () => [], () => [], 'primary');
  stores.push(store);
  stream.emit({ type: E.AGENT_START, id: 'start', timestamp: 1, data: { instanceId: 'primary' } });
  stream.emit({ type: E.AGENT_END, id: 'child-call', timestamp: 2, data: { agentName: 'task', result: 'done' } });
  expect(store.getSnapshot().isThinking).toBe(true);
  stream.emit({ type: E.AGENT_END, id: 'end', timestamp: 3, data: { instanceId: 'primary' } });
  expect(store.getSnapshot().isThinking).toBe(false);
});

it('keeps generation estimates scoped and available across view subscriptions, resetting on retry and history replacement', () => {
  const { store, stream } = setup();
  const send = (type: E, timestamp: number, data: Record<string, unknown> = {}, parentId?: string) =>
    stream.emit({ type, timestamp, data, parentId, id: 'rate' });
  send(E.MODEL_REQUEST_START, 0);
  send(E.THOUGHT_CHUNK, 5000, { thinking: true });
  send(E.THOUGHT_CHUNK, 10000, { chunk: 'first' });
  send(E.ASSISTANT_CHUNK, 12000, { chunk: 'a'.repeat(160) });
  expect(store.getSnapshot().generationRate).toBe(20);
  send(E.ASSISTANT_CHUNK, 13000, { chunk: 'a'.repeat(4000) }, 'different-agent');
  expect(store.getSnapshot().generationRate).toBe(20);
  send(E.MODEL_REQUEST_END, 14000);
  send(E.TOOL_OUTPUT_CHUNK, 16000, { chunk: 'output'.repeat(1000) });
  expect(store.getSnapshot().generationRate).toBe(20);
  send(E.MODEL_STREAM_RESET, 20000);
  expect(store.getSnapshot().generationRate).toBeUndefined();
  send(E.ASSISTANT_CHUNK, 22000, { chunk: 'first' });
  send(E.ASSISTANT_CHUNK, 24000, { chunk: 'a'.repeat(80) });
  expect(store.getSnapshot().generationRate).toBe(10);
  store.refresh(true);
  expect(store.getSnapshot().generationRate).toBeUndefined();
});

it('projects appended records incrementally and preserves unrelated settled rows', () => {
  const stream = new ActivityStream();
  const messages: Message[] = [];
  const reconstruct = vi.fn((items: Message[]) => reconstructToolCallsFromMessages(items, { get: () => null }));
  const store = new ConversationViewStore(stream, () => messages, reconstruct);
  stores.push(store);
  for (let index = 0; index < 500; index++) {
    const message: Message = { id: `message-${index}`, role: 'user', content: `${index}` };
    messages.push(message);
    stream.emit({ type: E.CONVERSATION_MESSAGE_ADDED, id: `append-${index}`, timestamp: index, data: { message } });
  }
  expect(reconstruct).toHaveBeenCalledTimes(1);
  stream.emit({ type: E.TOOL_CALL_START, id: 'done', timestamp: 500, data: { toolName: 'read', arguments: {} } });
  stream.emit({ type: E.TOOL_CALL_END, id: 'done', timestamp: 501, data: { success: true, result: { success: true, error: '', content: 'finished' } } });
  const settled = store.getSnapshot().activeToolCalls[0];
  const message: Message = { id: 'next', role: 'user', content: 'next' };
  messages.push(message);
  stream.emit({ type: E.CONVERSATION_MESSAGE_ADDED, id: 'next-event', timestamp: 502, data: { message } });
  expect(store.getSnapshot().activeToolCalls[0]).toBe(settled);
  expect(reconstruct).toHaveBeenCalledTimes(1);
});

it('swaps a streamed reply for its recorded message in one update and remembers its key', () => {
  const { store, stream } = setup();
  const send = (type: E, data: Record<string, unknown> = {}) => stream.emit({ type, id: 'reply', timestamp: 1, data });
  const reply = (id: string) => {
    send(E.ASSISTANT_CHUNK, { chunk: 'partial ' });
    const key = store.getSnapshot().streamingKey;
    send(E.ASSISTANT_CHUNK, { chunk: 'answer' });
    expect(store.getSnapshot().streamingKey).toBe(key);
    const seen: Array<[string | undefined, boolean]> = [];
    const unsubscribe = store.subscribe(() => {
      const view = store.getSnapshot();
      seen.push([view.streamingContent, view.messages.some(message => message.id === id)]);
    });
    send(E.CONVERSATION_MESSAGE_ADDED, { message: { id, role: 'assistant', content: 'partial answer', timestamp: 1 } });
    send(E.ASSISTANT_MESSAGE_COMPLETE);
    unsubscribe();
    expect(seen.every(([text, recorded]) => text === undefined && recorded)).toBe(true);
    expect(store.getSnapshot().streamedKeys?.get(id)).toBe(key);
    return key;
  };
  expect(reply('first')).not.toBe(reply('second'));
  expect(store.getSnapshot().streamedKeys?.size).toBe(2);
  send(E.CONVERSATION_CLEAR);
  expect(store.getSnapshot().streamedKeys).toBeUndefined();
});

it('keeps the last generation estimate through the next request until it has its own', () => {
  const { store, stream } = setup();
  const send = (type: E, timestamp: number, data: Record<string, unknown> = {}) => stream.emit({ type, id: 'rate', timestamp, data });
  send(E.MODEL_REQUEST_START, 0);
  send(E.ASSISTANT_CHUNK, 1000, { chunk: 'first' });
  send(E.ASSISTANT_CHUNK, 3000, { chunk: 'a'.repeat(160) });
  send(E.MODEL_REQUEST_END, 3000);
  for (const type of [E.AGENT_END, E.AGENT_START, E.MODEL_REQUEST_START]) {
    send(type, 4000);
    expect(store.getSnapshot().generationRate).toBe(20);
  }
  send(E.ASSISTANT_CHUNK, 5000, { chunk: 'first' });
  expect(store.getSnapshot().generationRate).toBe(20);
  send(E.ASSISTANT_CHUNK, 7000, { chunk: 'a'.repeat(80) });
  expect(store.getSnapshot().generationRate).toBe(10);
});

it('leaves a message where it was shown once it is recorded', () => {
  const { store, messages, emit } = setup();
  const typed: Message = { id: 'typed', role: 'user', content: '!ls', timestamp: 1 };
  store.addDisplayMessage(typed);
  const answer: Message = { id: 'answer', role: 'assistant', content: 'meanwhile', timestamp: 2 };
  for (const message of [answer, typed]) {
    messages.push(message);
    emit(E.CONVERSATION_MESSAGE_ADDED, { message });
  }
  expect(store.getSnapshot().messages.map(({ id }) => id)).toEqual(['typed', 'answer']);
});

it('does not end the command of the user with the turn', () => {
  const { store, emit } = setup();
  emit(E.TOOL_CALL_START, { toolName: 'bash', arguments: {}, userCommand: true }, 'mine');
  emit(E.TOOL_CALL_START, { toolName: 'bash', arguments: {} }, 'its');
  emit(E.AGENT_END, { interrupted: true });
  const status = (id: string) => store.getSnapshot().activeToolCalls.find(call => call.id === id)?.status;
  expect(status('its')).toBe('cancelled');
  expect(status('mine')).not.toBe('cancelled');
  emit(E.TOOL_CALL_END, { success: true, result: { success: true, content: 'done' } }, 'mine');
  expect(status('mine')).toBe('success');
});
