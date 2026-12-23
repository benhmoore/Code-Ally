import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import type { CommandHandler } from '@agent/CommandHandler.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { parsePrompt } from '@utils/parsePrompt.js';
import { mount, settle } from '../../components/__tests__/helpers/keys.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { edit } from '../editor.js';
import { usePrompt, type Prompt } from '../usePrompt.js';

const exit = vi.hoisted(() => vi.fn());
vi.mock('ink', async original => ({ ...await original<typeof import('ink')>(), useApp: () => ({ exit }) }));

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
  exit.mockClear();
  notify.mockClear();
  ServiceRegistry.getInstance().registerInstance('background_agent_manager', {
    listTasks: () => [{ id: 'agent-one', subAgent: child }], getTask: (id: string) => id === 'agent-one' ? { status: 'running' } : undefined,
  } as never);
});
afterEach(() => ServiceRegistry.getInstance().registerInstance('background_agent_manager', undefined as never));

const commands = { handleCommand: async () => ({ kind: 'exit' }) } as unknown as CommandHandler;

/** The prompt as the conversation in view changes. */
async function setup() {
  let prompt!: Prompt;
  const stream = new ActivityStream();
  const open = vi.fn();
  const resume = vi.fn();
  let draws = 0;
  function View({ id }: { id: string }) {
    draws++;
    prompt = usePrompt({
      conversationId: id, primaryAgent: main, foregroundAgent: id === 'main' ? main : child, foregroundAgentId: id,
      activityStream: stream, commands, history: null, open, resume, notify,
    });
    return null;
  }
  const press = mount(<View id="main"/>);
  await settle();
  const act = async (change: (prompt: Prompt) => void) => { change(prompt); await settle(); };
  return { act, open, look: async (id: string) => { press.rerender(<View id={id}/>); await settle(); }, read: () => prompt, draws: () => draws };
}

it('keeps a draft for each conversation, and gives it back', async () => {
  const { act, look, read } = await setup();
  await act(prompt => prompt.drafts.replace('main', 'for main'));
  await look('agent-one');
  expect(read().isEmpty).toBe(true);
  await act(prompt => prompt.drafts.append('main', 'and a queued one'));
  await act(prompt => prompt.drafts.append('agent-one', 'for the agent'));
  expect(read().drafts.get('agent-one').text).toBe('for the agent');
  await look('main');
  expect(read().drafts.get('main').text).toBe('for main\nand a queued one');
});

it('says what was put there until it is edited, and brings back what is cleared', async () => {
  const { act, read } = await setup();
  await act(prompt => prompt.drafts.insert('Saved prompt'));
  expect(read().drafts.isInserted('main')).toBe(true);
  await act(prompt => prompt.drafts.set('main', edit(prompt.drafts.get('main'), { type: 'insert', text: '!' })));
  expect(read().drafts.isInserted('main')).toBe(false);
  await act(prompt => prompt.drafts.replace('main', ''));
  expect(read().isEmpty).toBe(true);
  await act(prompt => prompt.drafts.set('main', edit(prompt.drafts.get('main'), { type: 'undo' })));
  expect(read().drafts.get('main').text).toBe('Saved prompt!');
});

it('gives back the draft that a rewind or a saved prompt was put over', async () => {
  const { act, look, read } = await setup();
  await act(prompt => prompt.drafts.replace('main', 'half written'));
  await look('agent-one');
  await act(prompt => prompt.drafts.replace('agent-one', 'for the agent'));
  await act(prompt => prompt.drafts.insert('An earlier message'));
  await look('main');
  expect(read().drafts.get('main').text).toBe('An earlier message');
  await act(prompt => prompt.drafts.set('main', edit(prompt.drafts.get('main'), { type: 'undo' })));
  expect(read().drafts.get('main').text).toBe('half written');
  expect(read().drafts.get('agent-one').text).toBe('for the agent');
});

it('sends to the conversation in view, and an answer to the agent that asked', async () => {
  const { act, look } = await setup();
  await look('agent-one');
  await act(prompt => expect(prompt.submit('send', parsePrompt('hello'))).toBe(true));
  await act(prompt => prompt.instruct('do less', 'main-owner'));
  await act(prompt => prompt.instruct('do more', 'agent-one-owner'));
  await act(prompt => prompt.wake('a task ended', []));
  expect(sent).toEqual(['agent-one auto hello', 'main auto do less', 'agent-one auto do more', 'main internal a task ended']);
});

it('says when the agent that asked is gone, rather than telling another one', async () => {
  const { act } = await setup();
  await act(prompt => prompt.instruct('stop', 'agent-two-owner'));
  expect(sent).toEqual([]);
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('has finished'), { failed: true });
});

it('draws what is around the prompt again only when the prompt fills or empties', async () => {
  const { act, draws } = await setup();
  await act(prompt => prompt.drafts.replace('main', 'a'));
  const drawn = draws();
  await act(prompt => prompt.drafts.replace('main', 'ab'));
  expect(draws()).toBe(drawn);
  await act(prompt => prompt.drafts.replace('main', ''));
  expect(draws()).toBe(drawn + 1);
});

it('leaves at once when nothing runs, and asks first when something would stop', async () => {
  const { act, open } = await setup();
  await act(prompt => prompt.submit('send', parsePrompt('/exit')));
  expect(exit).toHaveBeenCalledOnce();
  exit.mockClear();
  ServiceRegistry.getInstance().registerInstance('background_task_registry', {
    list: () => [{ status: 'running' }], arrivalOf: () => ({ kind: 'arrival', from: 'agent', subject: 'Review the parser' }),
  } as never);
  try {
    await act(prompt => prompt.submit('send', parsePrompt('/exit')));
    expect(exit).not.toHaveBeenCalled();
    const { page } = open.mock.lastCall![0];
    const at = walk(page);
    expect(await at.page()).toMatchObject({ title: 'Exit and stop 1 agent?', body: { text: 'Review the parser' } });
    await at.choose('confirm');
    expect(exit).toHaveBeenCalledOnce();
  } finally { ServiceRegistry.getInstance()['_services'].delete('background_task_registry'); }
});
