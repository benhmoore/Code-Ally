import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { parsePrompt } from '@utils/parsePrompt.js';
import { mount, settle } from '../../components/__tests__/helpers/keys.js';
import { edit } from '../editor.js';
import { usePrompt, type Prompt } from '../usePrompt.js';

const sent: string[] = [];
const agentNamed = (id: string): Agent => ({
  getInstanceId: () => `${id}-owner`, getActivityStream: () => new ActivityStream(id), getModelClient: () => ({ modelName: 'fixture' }),
  canAcceptSteering: () => false,
  getSession: () => ({ submit: async (text: string, { mode }: { mode: string }) => {
    sent.push(`${id} ${mode} ${text}`);
    return { kind: 'completed' };
  } }),
}) as unknown as Agent;
const main = agentNamed('main');
const child = agentNamed('agent-one');
const notify = vi.fn();

beforeEach(() => {
  sent.length = 0;
  notify.mockClear();
  ServiceRegistry.getInstance().registerInstance('background_agent_manager', {
    listTasks: () => [{ id: 'agent-one', subAgent: child }], getTask: (id: string) => id === 'agent-one' ? { status: 'running' } : undefined,
  } as never);
});
afterEach(() => ServiceRegistry.getInstance().registerInstance('background_agent_manager', undefined as never));

/** The prompt as the conversation in view changes. */
async function setup() {
  let prompt!: Prompt;
  const stream = new ActivityStream();
  const open = vi.fn();
  const resume = vi.fn();
  function View({ id }: { id: string }) {
    prompt = usePrompt({
      conversationId: id, primaryAgent: main, foregroundAgent: id === 'main' ? main : child, foregroundAgentId: id,
      activityStream: stream, commands: null, history: null, open, resume, notify,
    });
    return null;
  }
  const press = mount(<View id="main"/>);
  await settle();
  const act = async (change: (prompt: Prompt) => void) => { change(prompt); await settle(); };
  return { act, look: async (id: string) => { press.rerender(<View id={id}/>); await settle(); }, read: () => prompt };
}

it('keeps a draft for each conversation, and gives it back', async () => {
  const { act, look, read } = await setup();
  await act(prompt => prompt.write(edit(prompt.draft, { type: 'replace', text: 'for main' })));
  await look('agent-one');
  expect(read().isEmpty).toBe(true);
  await act(prompt => prompt.append('main', 'and a queued one'));
  await act(prompt => prompt.append('agent-one', 'for the agent'));
  expect(read().draft.text).toBe('for the agent');
  await look('main');
  expect(read().draft.text).toBe('for main\nand a queued one');
});

it('says what was put there until it is edited, and brings back what is cleared', async () => {
  const { act, read } = await setup();
  await act(prompt => prompt.insert('Saved prompt'));
  expect(read().isInserted).toBe(true);
  await act(prompt => prompt.write(edit(prompt.draft, { type: 'insert', text: '!' })));
  expect(read().isInserted).toBe(false);
  await act(prompt => prompt.clear());
  expect(read().isEmpty).toBe(true);
  await act(prompt => prompt.write(edit(prompt.draft, { type: 'undo' })));
  expect(read().draft.text).toBe('Saved prompt!');
});

it('sends to the conversation in view, and an answer to the agent that asked', async () => {
  const { act, look } = await setup();
  await look('agent-one');
  await act(prompt => expect(prompt.submit('send', parsePrompt('hello'))).toBe(true));
  await act(prompt => prompt.instruct('do less', 'main-owner'));
  await act(prompt => prompt.instruct('do more', 'agent-one-owner'));
  await act(prompt => prompt.wake('a task ended'));
  expect(sent).toEqual(['agent-one auto hello', 'main auto do less', 'agent-one auto do more', 'main internal a task ended']);
});

it('says when the agent that asked is gone, rather than telling another one', async () => {
  const { act } = await setup();
  await act(prompt => prompt.instruct('stop', 'agent-two-owner'));
  expect(sent).toEqual([]);
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('has finished'), { failed: true });
});
