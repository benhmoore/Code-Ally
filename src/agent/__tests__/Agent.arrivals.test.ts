/** What reaches an agent, or happens to it, besides what the user says: never at the cost of a reply, never lost, always told. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import type { LLMResponse, ModelClient } from '../../llm/ModelClient.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { prepareConversationResume } from '../../services/ConversationResume.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { ToolActivationRegistry } from '../../services/ToolActivationRegistry.js';
import { SessionManager } from '../../services/SessionManager.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { ActivityEventType, type Message } from '../../types/index.js';
import { Agent, type AgentMessageSource } from '../Agent.js';

interface Request { messages: readonly Message[]; signal?: AbortSignal; stream: (text: string) => void; finish: (response?: Partial<LLMResponse>) => void }

const stream = new ActivityStream();
const agents: Agent[] = [];
function setup() {
  const requests: Request[] = [];
  const model = {
    modelName: 'fixture', endpoint: 'http://fixture.invalid',
    send: vi.fn((messages: readonly Message[], options: { signal?: AbortSignal } = {}) => new Promise<LLMResponse>(resolve => {
      let written = '';
      options.signal?.addEventListener('abort', () => resolve({ role: 'assistant', content: '', interrupted: true }), { once: true });
      requests.push({
        messages: structuredClone([...messages]), signal: options.signal,
        stream: text => {
          written += text;
          stream.emit({ id: 'chunk', type: ActivityEventType.ASSISTANT_CHUNK, timestamp: Date.now(), data: { chunk: text } });
        },
        finish: response => resolve({ role: 'assistant', content: written, ...response } as LLMResponse),
      });
    })),
    close: vi.fn(),
  };
  const agent = new Agent(model as unknown as ModelClient, new ToolManager([]), stream, { config: { ...DEFAULT_CONFIG, model: 'fixture' } });
  agents.push(agent);
  const request = async (index: number) => {
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index));
    return requests[index]!;
  };
  const said = () => agent.getMessages().map(({ role, content }) => `${role}: ${content}`);
  const marks = () => agent.getSession().getSnapshot().marks.map(({ id: _id, timestamp: _timestamp, ...mark }) => mark);
  return { agent, model, requests, request, said, marks };
}
const source = (more: Partial<AgentMessageSource> = {}): AgentMessageSource => ({
  messageId: 'm1', sender: 'child', arrival: { kind: 'arrival', from: 'agent', status: 'done', subject: 'Fixture child' }, ...more,
});
const ARRIVAL = { kind: 'arrival', from: 'agent', status: 'done', subject: 'Fixture child' };
const contents = ({ messages }: Request) => messages.map(message => message.content);

afterEach(async () => { await Promise.all(agents.splice(0).map(agent => agent.cleanup())); });

describe('a message from an agent', () => {
  it('waits until the reply being written is whole, and is answered in the same turn', async () => {
    const { agent, request, said, marks } = setup();
    const turn = agent.sendMessage('Go');
    const first = await request(0);
    first.stream('Half a ');
    const { admitted } = agent.receiveAgentMessage('The result', source());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(first.signal?.aborted).toBeFalsy();
    first.stream('sentence, whole.');
    first.finish();
    const second = await request(1);
    expect(await admitted).toBe(true);
    expect(contents(second).join()).toContain('The result');
    second.stream('Got it.');
    second.finish();
    await expect(turn).resolves.toBe('Got it.');
    expect(said()).toEqual(['user: Go', 'assistant: Half a sentence, whole.', 'user: The result', 'assistant: Got it.']);
    expect(marks()).toEqual([ARRIVAL]);
  });

  it('is read once, together with others that came meanwhile', async () => {
    const { agent, model, request, said } = setup();
    const turn = agent.sendMessage('Go');
    const first = await request(0);
    agent.receiveAgentMessage('One', source());
    agent.receiveAgentMessage('Two', source({ messageId: 'm2' }));
    agent.receiveAgentMessage('Known already', source({ messageId: 'm3', isCurrent: () => false }));
    first.stream('Reply');
    first.finish();
    (await request(1)).stream('Both read');
    (await request(1)).finish();
    await turn;
    expect(model.send).toHaveBeenCalledTimes(2);
    expect(said().filter(text => text.startsWith('user'))).toEqual(['user: Go', 'user: One', 'user: Two']);
  });

  it('is there for the next turn when the user stops this one', async () => {
    const { agent, model, request, said, marks } = setup();
    const turn = agent.sendMessage('Go');
    (await request(0)).stream('Half a ');
    const { admitted } = agent.receiveAgentMessage('The result', source());
    agent.interrupt({ kind: 'user_cancel' });
    await turn;
    expect(await admitted).toBe(true);
    expect(model.send).toHaveBeenCalledOnce();
    expect(said()).toContain('user: The result');
    expect(marks()).toMatchObject([{ kind: 'interrupted' }, ARRIVAL]);
    const next = agent.sendMessage('Go on');
    const second = await request(1);
    expect(contents(second).join()).toContain('The result');
    second.finish({ content: 'Done' });
    await next;
  });

  it('begins no turn when it tells of what the user stopped', async () => {
    const { agent, model, request, said, marks } = setup();
    const stopped = { ...ARRIVAL, status: 'cancelled' as const };
    const { admitted, completion } = agent.receiveAgentMessage('Stopped', source({ forNextTurn: true, arrival: stopped as never }));
    expect(await admitted).toBe(true);
    await completion;
    expect(model.send).not.toHaveBeenCalled();
    expect(marks()).toEqual([stopped]);
    const next = agent.sendMessage('Go on');
    const first = await request(0);
    expect(contents(first).join()).toContain('Stopped');
    first.finish({ content: 'Done' });
    await next;
    expect(said()).toEqual(['user: Stopped', 'user: Go on', 'assistant: Done']);
  });

  it('is not left waiting by a turn that fails before its first step', async () => {
    const { agent, said } = setup();
    let admitted: Promise<boolean> | undefined;
    vi.spyOn(agent as unknown as { executeMessageTurn: () => Promise<string> }, 'executeMessageTurn').mockImplementationOnce(async () => {
      admitted = agent.receiveAgentMessage('The result', source()).admitted;
      throw new Error('Not prepared');
    });
    await expect(agent.sendMessage('Go')).rejects.toThrow('Not prepared');
    expect(await admitted).toBe(true);
    expect(said()).toEqual(['user: The result']);
  });

  it('starts a turn of its own when the last one had no step left', async () => {
    const { agent, request, said } = setup();
    const stop = stream.subscribe(ActivityEventType.AGENT_END, () => {
      stop();
      void agent.receiveAgentMessage('The result', source());
    });
    const turn = agent.sendMessage('Go');
    (await request(0)).finish({ content: 'Done' });
    await turn;
    const second = await request(1);
    expect(contents(second).join()).toContain('The result');
    second.finish({ content: 'Read' });
    await vi.waitFor(() => expect(said().at(-1)).toBe('assistant: Read'));
  });

  it('does not hold back what the user says, which steers at once', async () => {
    const { agent, request, said } = setup();
    const turn = agent.sendMessage('Go');
    const first = await request(0);
    first.stream('Half a ');
    agent.receiveAgentMessage('The result', source());
    agent.addUserInterjection('Shorter');
    agent.interrupt({ kind: 'user_interjection', sender: 'user' });
    const second = await request(1);
    expect(first.signal?.aborted).toBe(true);
    expect(contents(second).join()).toContain('Shorter');
    expect(contents(second).join()).toContain('The result');
    second.finish({ content: 'Short' });
    await turn;
    expect(said()).toEqual(['user: Go', 'assistant: Half a ', 'user: Shorter', 'user: The result', 'assistant: Short']);
  });
});

describe('marks in the conversation', () => {
  let directory: string;
  let sessions: SessionManager;
  const registry = ServiceRegistry.getInstance();
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ally-marks-'));
    sessions = new SessionManager({ sessionsDir: directory });
    await sessions.initialize();
    registry.registerInstance('session_manager', sessions);
  });
  afterEach(async () => {
    await Promise.all(agents.splice(0).map(agent => agent.cleanup()));
    await sessions.cleanup();
    registry['_services'].delete('session_manager');
    await rm(directory, { recursive: true, force: true });
  });
  const saved = async (id = sessions.getCurrentSession()!) => {
    await sessions.forceSave();
    return prepareConversationResume(await sessions.getSessionData(id)).state;
  };

  it('are the same after a resume, and are never sent to the model', async () => {
    const { agent, request, marks } = setup();
    const turn = agent.sendMessage('Go');
    (await request(0)).stream('Half a ');
    agent.interrupt({ kind: 'user_cancel' });
    await turn;
    expect(marks()).toEqual([{ kind: 'interrupted', text: expect.stringContaining('Interrupted') }]);
    const live = agent.getSession().getSnapshot();
    const state = await saved();
    const resumed = setup();
    resumed.agent.getSession().resume(state);
    const view = resumed.agent.getSession().getSnapshot();
    expect(view.marks).toEqual(live.marks);
    expect(view.messages.map(message => message.id)).toEqual(live.messages.map(message => message.id));
    const next = resumed.agent.sendMessage('Go on');
    const asked = await resumed.request(0);
    expect(asked.messages.some(message => message.metadata?.marks)).toBe(false);
    expect(asked.messages.some(message => message.role !== 'assistant' && message.content === '')).toBe(false);
    asked.finish({ content: 'Done' });
    await next;
  });

  it('of a rewind stay with the conversation that was rewound', async () => {
    const { agent, request, marks } = setup();
    for (const [index, text] of ['First', 'Second'].entries()) {
      const turn = agent.sendMessage(text);
      (await request(index)).finish({ content: `Reply ${index}` });
      await turn;
    }
    const before = await saved();
    await agent.rewindToMessage(1, { undoneFiles: [{ path: 'a.ts', outcome: 'restored' }], failedRestorations: [] });
    expect(marks()).toEqual([{ kind: 'rewind', undoneFiles: [{ path: 'a.ts', outcome: 'restored' }], failedRestorations: [] }]);
    expect((await saved()).transcript.at(-1)?.metadata?.marks).toHaveLength(1);
    // Going back again to the same place says so once.
    const turn = agent.sendMessage('Second, again');
    (await request(2)).finish({ content: 'Reply' });
    await turn;
    await agent.rewindToMessage(1);
    expect(marks()).toEqual([{ kind: 'rewind' }]);
    // The branch from before the rewind was never rewound.
    agent.getSession().resume(before);
    expect(marks()).toEqual([]);
    expect(agent.getMessages()).toHaveLength(4);
  });

  it('tell how work ended that a call left running, and that nobody saw it end', async () => {
    const { agent } = setup();
    const started = (id: string): Message[] => [
      { role: 'assistant', content: '', timestamp: 10, tool_calls: [{ id, type: 'function', function: { name: 'agent', arguments: { task_prompt: 'x' } } }] },
      { role: 'tool', content: 'started', tool_call_id: id, timestamp: 11, metadata: { tool_status: { [id]: 'success' }, tool_result: { [id]: { content: 'started', task: `task-${id}` } } } },
    ];
    await agent.recordTogether([{ role: 'user', content: 'Go', timestamp: 9 }, ...started('failed'), ...started('lost')]);
    agent.recordTaskEnd({ id: 'task-failed', callId: 'failed', startTime: 11 }, { status: 'error', endTime: 500, error: 'Model unavailable' });
    const tasks = (of: Agent) => of.getSession().getSnapshot().activeToolCalls.map(call => call.task);
    expect(tasks(agent)[0]).toEqual({ id: 'task-failed', status: 'error', endTime: 500, error: 'Model unavailable' });
    const resumed = setup();
    resumed.agent.getSession().resume({ messages: agent.getContextMessages(), transcript: agent.getTranscript() } as never);
    expect(tasks(resumed.agent)).toEqual([
      { id: 'task-failed', status: 'error', endTime: 500, error: 'Model unavailable' }, { id: 'task-lost', status: 'interrupted' },
    ]);
    expect(resumed.agent.getContextMessages().some(message => message.metadata?.marks)).toBe(false);
  });

  it('admits the first autosave before shutdown flushes the session', async () => {
    const { agent } = setup();
    await agent.recordTogether([{ role: 'user', content: 'Last message', timestamp: 9 }]);
    await agent.stopAndDrain();
    expect(sessions.getCurrentSession()).toBeTruthy();
    expect((await saved()).transcript).toContainEqual(expect.objectContaining({ content: 'Last message' }));
  });

  it('leave out the end of work that another conversation started', async () => {
    const { agent } = setup();
    await agent.recordTogether([{ role: 'user', content: 'Go', timestamp: 9 }]);
    const before = agent.getTranscript().length;
    agent.recordTaskEnd({ id: 'task', callId: 'call-from-before-clear', startTime: 11 }, { status: 'done', endTime: 500 });
    expect(agent.getTranscript()).toHaveLength(before);
  });

  it('do not keep a conversation from opening when they are damaged', () => {
    const { agent, marks } = setup();
    const transcript = [
      { id: 'u', role: 'user', content: 'Hello', timestamp: 1 },
      { id: 'x', role: 'system', content: '', timestamp: 2, metadata: { persistent: true, marks: [null, { kind: 'interrupted', text: 'Stopped' }] } },
      { id: 'y', role: 'system', content: '', timestamp: 3, metadata: { persistent: true, marks: 'damaged' } },
    ];
    agent.getSession().resume({ messages: transcript.slice(0, 1), transcript } as never);
    expect(marks()).toEqual([{ kind: 'interrupted', text: 'Stopped' }]);
  });
});

it('leaves interruption reminders and activated tools behind when switching sessions', async () => {
  const registry = ServiceRegistry.getInstance();
  const tools = new ToolActivationRegistry();
  registry.registerInstance('tool_activation_registry', tools);
  try {
    const { agent, request } = setup();
    const turn = agent.sendMessage('Start a task');
    await request(0);
    tools.activate(agent.instanceId, ['agent']);
    agent.interrupt({ kind: 'user_cancel' });
    await turn;
    agent.getSession().resume({ messages: [], transcript: [] } as never);
    const next = agent.sendMessage('Hello');
    const response = await request(1);
    response.stream('Hi');
    response.finish();
    await next;
    expect.soft(contents(response).join()).not.toContain('User interrupted');
    expect(tools.get(agent.instanceId)).toEqual([]);
  } finally {
    registry['_services'].delete('tool_activation_registry');
  }
});
