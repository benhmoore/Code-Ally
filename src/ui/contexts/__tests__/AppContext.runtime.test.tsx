import React, { useEffect } from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { expect, it } from 'vitest';
import { AppProvider, useAppContext, type AppContextValue } from '../AppContext.js';
import { DEFAULT_CONFIG } from '../../../config/defaults.js';
import { ActivityStream } from '../../../services/ActivityStream.js';
import { useConversationSelector } from '../../hooks/useConversationSelector.js';
import { ConversationViewStore, type ConversationViewSnapshot } from '../../../services/ConversationViewStore.js';
import { ActivityEventType, type Message } from '../../../types/index.js';

const selectView = (view: ConversationViewSnapshot) => view;

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 30;
  isTTY = true;
  write = (): boolean => true;
}

it('exposes the authoritative runtime to application consumers and keeps notices across remounts', async () => {
  const stream = new ActivityStream();
  const messages: Message[] = [{ id: 'user', role: 'user', content: 'hello', timestamp: 1 }];
  const store = new ConversationViewStore(stream, () => messages, () => []);
  let context: AppContextValue | undefined;
  let runtime: ConversationViewSnapshot | undefined;
  const Harness = () => {
    const value = useAppContext();
    const view = useConversationSelector(store, selectView);
    useEffect(() => { context = value; runtime = view; }, [value, view]);
    return null;
  };
  const mount = () => render(<AppProvider initialConfig={DEFAULT_CONFIG} conversationStore={store}><Harness /></AppProvider>, {
    stdout: new FakeStdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  let instance = mount();
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime?.messages[0]?.content).toBe('hello');
    context!.actions.addMessage({ role: 'assistant', content: 'notice', timestamp: 2 });
    stream.emit({ id: 'start', type: ActivityEventType.AGENT_START, timestamp: 3, data: {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime?.isThinking).toBe(true);
    expect(runtime?.messages.map(message => message.content)).toEqual(['hello', 'notice']);
    instance.unmount();
    messages.push({ id: 'reply', role: 'assistant', content: 'reply', timestamp: 4 });
    stream.emit({ id: 'message', type: ActivityEventType.CONVERSATION_MESSAGE_ADDED, timestamp: 4, data: { message: messages[1]! } });
    stream.emit({ id: 'end', type: ActivityEventType.AGENT_END, timestamp: 5, data: {} });
    instance = mount();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime?.messages.map(message => message.content)).toEqual(['hello', 'notice', 'reply']);
    expect(runtime?.isThinking).toBe(false);
  } finally {
    instance.unmount();
    store.close();
  }
});

it('applies UI tool expansion to the authoritative projection and retains it across frontend mounts', async () => {
  const stream = new ActivityStream();
  const store = new ConversationViewStore(stream, () => [], () => []);
  let context: AppContextValue | undefined;
  let runtime: ConversationViewSnapshot | undefined;
  function Harness() {
    const value = useAppContext();
    const view = useConversationSelector(store, selectView);
    useEffect(() => { context = value; runtime = view; }, [value, view]);
    return null;
  }
  const mount = () => render(<AppProvider initialConfig={DEFAULT_CONFIG} conversationStore={store}><Harness/></AppProvider>, {
    stdout: new FakeStdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  let instance = mount();
  try {
    stream.emit({ id: 'tool', type: ActivityEventType.TOOL_CALL_START, timestamp: 1,
      data: { toolName: 'read', arguments: {}, collapsed: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    store.toggleToolCallExpanded('tool');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store.getSnapshot().activeToolCalls[0]?.expanded).toBe(true);
    expect(runtime!.activeToolCalls[0]?.expanded).toBe(true);
    instance.unmount();
    instance = mount();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime!.activeToolCalls[0]?.expanded).toBe(true);
    store.toggleToolCallExpanded('tool');
    context!.actions.setContextUsage(27);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime!.activeToolCalls[0]?.expanded).toBe(false);
    expect(store.getSnapshot().contextUsage).toBe(27);
    expect(runtime!.contextUsage).toBe(27);
  } finally { instance.unmount(); store.close(); }
});
