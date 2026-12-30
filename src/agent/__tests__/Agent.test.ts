/**
 * Agent tests - focusing on interruption handling
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { Agent } from '../Agent.js';
import { ToolManager } from '@tools/ToolManager.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { validateToolCalls } from '@llm/toolCalls.js';
import type { ModelClient, LLMResponse, SendOptions } from '@llm/ModelClient.js';
import { ActivityEventType, type Message, type Config, type ToolExecutionContext } from '@shared/index.js';
import { AGENT_CONFIG } from '../../config/constants.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { WaitTool } from '../../tools/WaitTool.js';
import { BlockObjectiveTool } from '../../tools/BlockObjectiveTool.js';
import { CompleteObjectiveTool } from '../../tools/CompleteObjectiveTool.js';
import { RunSupervisor } from '../../services/RunSupervisor.js';
import { TodoManager } from '../../services/TodoManager.js';
import type { TurnController } from '../TurnController.js';
import { RunPolicyManager, DEFAULT_INTERACTIVE_RUN_POLICY } from '../../services/RunPolicyManager.js';

describe('Agent - Interruption Handling', () => {
  let agent: Agent;
  let mockModelClient: ModelClient;
  let toolManager: ToolManager;
  let activityStream: ActivityStream;
  let mockConfig: Config;

  it('waits for idle compaction before starting a new model turn', async () => {
    let finish!: () => void;
    const compact = vi.spyOn(agent, 'compactCurrentConversation').mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    const compaction = agent.requestCompaction();
    await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
    const turn = agent.sendMessage('Continue the objective.');
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mockModelClient.send).not.toHaveBeenCalled();
      finish();
      await compaction;
      await turn;
      expect(mockModelClient.send).toHaveBeenCalled();
    } finally { finish(); }
  });

  it('adds what a message refers to below it, before the model reads either', async () => {
    const attach = vi.fn(async () => {
      expect(mockModelClient.send).not.toHaveBeenCalled();
      agent.addMessage({ role: 'user', content: 'attached' });
    });
    await agent.sendMessage('see the file', { attach });
    expect(attach).toHaveBeenCalledOnce();
    const said = agent.getMessages().map(message => message.content);
    expect(said.indexOf('attached')).toBeGreaterThan(said.indexOf('see the file'));
    expect(mockModelClient.send).toHaveBeenCalled();
  });

  it('asks the model nothing when the user stops it while something is attached', async () => {
    await agent.sendMessage('see the file', { attach: async () => { agent.interrupt({ kind: 'user_cancel' }); } });
    expect(mockModelClient.send).not.toHaveBeenCalled();
    expect(agent.isProcessing()).toBe(false);
  });

  it('records messages that belong together at once when idle, and at a safe point during a turn', async () => {
    const pair: Message[] = [{ role: 'user', content: '!ls' }, { role: 'user', content: 'its result' }];
    await agent.recordTogether(pair);
    expect(agent.getMessages().slice(-2).map(message => message.content)).toEqual(['!ls', 'its result']);

    let finish!: () => void;
    vi.spyOn(agent as any, 'executeMessageTurn').mockImplementation(() =>
      new Promise<string>(resolve => { finish = () => resolve('done'); }));
    const turn = agent.sendMessage('Work');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const before = agent.getMessages().length;
    const recorded = agent.recordTogether(pair);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(agent.getMessages()).toHaveLength(before);
    finish();
    await Promise.all([turn, recorded]);
    expect(agent.getMessages().slice(-2).map(message => message.content)).toEqual(['!ls', 'its result']);
  });

  it('queues external compaction until the admitted turn reaches a safe boundary', async () => {
    let finish!: () => void;
    vi.spyOn(agent as any, 'executeMessageTurn').mockImplementation(() =>
      new Promise<string>(resolve => { finish = () => resolve('done'); }));
    const compact = vi.spyOn(agent, 'compactCurrentConversation').mockResolvedValue({} as never);
    const turn = agent.sendMessage('Work');
    const compaction = agent.requestCompaction();
    expect(compact).not.toHaveBeenCalled();
    finish();
    await Promise.all([turn, compaction]);
    expect(compact).toHaveBeenCalledOnce();
    expect(agent.isProcessing()).toBe(false);
  });

  it('does not start a waiting turn after the user cancels it', async () => {
    let finish!: () => void;
    const compact = vi.spyOn(agent, 'compactCurrentConversation').mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    const compaction = agent.requestCompaction();
    await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
    const turn = agent.sendMessage('Continue');
    agent.interrupt({ kind: 'user_cancel' });
    finish();
    await Promise.all([compaction, turn]);
    expect(mockModelClient.send).not.toHaveBeenCalled();
    expect(agent.isProcessing()).toBe(false);
  });

  it('cancels a compaction between turns without spoiling the next one', async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn((agent as any).agentCompactor, 'compactAndApply').mockImplementation(((context: { signal: AbortSignal }) => {
      signals.push(context.signal);
      return signals.length > 1 ? Promise.resolve({}) : new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(context.signal.reason));
      });
    }) as never);
    const session = agent.getSession();
    const compaction = agent.requestCompaction();
    const rejection = expect(compaction).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    session.cancel();
    expect(session.getSnapshot().isCancelling).toBe(true);
    await rejection;
    await vi.waitFor(() => expect(session.getSnapshot().isCancelling).toBe(false));
    await agent.requestCompaction();
    expect(signals[1]!.aborted).toBe(false);
  });

  it('stops being cancelled when a turn started outside the session ends', async () => {
    let finish!: () => void;
    vi.spyOn(agent as any, 'executeMessageTurn').mockImplementation(() =>
      new Promise<string>(resolve => { finish = () => resolve('done'); }));
    const session = agent.getSession();
    const turn = agent.sendMessage('Work');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const seen: boolean[] = [];
    session.subscribe(() => seen.push(session.getSnapshot().isCancelling));
    session.cancel();
    finish();
    await turn;
    expect(seen[0]).toBe(true);
    expect(seen.at(-1)).toBe(false);
  });

  it('drains standalone compaction before releasing runtime resources', async () => {
    let finish!: () => void;
    const compact = vi.spyOn(agent, 'compactCurrentConversation').mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    const compaction = agent.requestCompaction();
    await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
    const cleanup = agent.cleanup();
    expect(mockModelClient.close).not.toHaveBeenCalled();
    await expect(agent.requestCompaction()).rejects.toThrow('closing');
    finish();
    await Promise.all([compaction, cleanup]);
    expect(mockModelClient.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])('drains the admitted turn before cleanup (turn failure: %s)', async fails => {
    let finish!: () => void;
    vi.spyOn(agent as any, 'executeMessageTurn').mockImplementation(() => new Promise<string>((resolve, reject) => {
      finish = () => fails ? reject(new Error('turn failed')) : resolve('done');
    }));
    const turn = agent.sendMessage('work').catch(error => error);
    const cleanup = agent.cleanup();
    expect(agent.cleanup()).toBe(cleanup);
    expect(mockModelClient.close).not.toHaveBeenCalled();
    await expect(agent.sendMessage('late work')).rejects.toThrow('closing');
    expect(() => agent.resetForReuse()).toThrow('active or closing');
    finish();
    await turn;
    await cleanup;
    expect(agent.isProcessing()).toBe(false);
    expect(mockModelClient.close).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    // Create mock config
    mockConfig = {
      ...DEFAULT_CONFIG,
      model: 'test-model',
      endpoint: 'http://localhost:11434',
      context_size: 8192,
      temperature: 0.7,
      max_tokens: 2048,
      bash_timeout: 120000,
      permission_mode: 'manual',
      parallel_tools: false,
      theme: 'auto',
      show_thinking_in_chat: false,
      show_full_tool_output: false,
      tool_call_activity_timeout: 120,
      stream_responses: true,
      diff_display_enabled: true,
      diff_display_max_file_size: 1048576,
      diff_display_context_lines: 3,
      diff_display_theme: 'github',
      diff_display_color_removed: 'red',
      diff_display_color_added: 'green',
      diff_display_color_modified: 'yellow',
      tool_result_max_context_percent: 20,
      tool_result_min_tokens: 200,
      setup_completed: true,
    };

    // Create mock model client that captures sent messages
    // Use a closure variable to track state across calls
    const capturedMessages: Message[][] = [];
    let nextResponseInterrupted = false;

    mockModelClient = {
      send: vi.fn(async (messages: Message[]): Promise<LLMResponse> => {
        capturedMessages.push([...messages]);

        // Check if we should return an interrupted response
        if (nextResponseInterrupted) {
          nextResponseInterrupted = false;
          agent.interrupt();
          return {
            role: 'assistant' as const, content: '',
            tool_calls: [],
            interrupted: true,
          };
        }

        return {
          role: 'assistant' as const, content: 'Mock response',
          tool_calls: [],
          interrupted: false,
        };
      }),
      close: vi.fn(),
      cancel: vi.fn(),
      setModelName: vi.fn(),
      // Helper to simulate interruption on next request
      setNextResponseInterrupted: (value: boolean) => {
        nextResponseInterrupted = value;
      },
    } as any;

    // Store captured messages on the mock for test access
    (mockModelClient as any).capturedMessages = capturedMessages;

    // Create activity stream
    activityStream = new ActivityStream();

    // Create tool manager with empty tools array
    toolManager = new ToolManager([]);

    // Create agent (system prompt generated dynamically in sendMessage)
    agent = new Agent(mockModelClient, toolManager, activityStream, {
      config: mockConfig,
      isDelegatedAgent: false,
    });
  });

  describe('malformed tool batches', () => {
    const invalid = (calls: unknown[]) => validateToolCalls({
      role: 'assistant', content: 'Preparing a call', tool_calls: calls,
    } as LLMResponse);

    it('requests a correction without persisting an invalid call or inventing a result', async () => {
      const send = vi.mocked(mockModelClient.send);
      send.mockResolvedValueOnce(invalid([null]));
      await expect(agent.sendMessage('Read a file')).resolves.toBe('Mock response');
      expect(send).toHaveBeenCalledTimes(2);
      const retry = send.mock.calls[1]![0];
      expect(retry.some(message => message.content.includes('tool call validation errors'))).toBe(true);
      for (const history of [retry, agent.getTranscript()]) {
        expect(history.some(message => message.tool_calls?.length || message.role === 'tool')).toBe(false);
      }
    });

    it('stops after one unsuccessful repair without dispatching a valid sibling', async () => {
      const send = vi.mocked(mockModelClient.send);
      const mixed = () => invalid([{ name: 'read', arguments: { file_path: 'unused' } }, { function: {} }]);
      send.mockResolvedValueOnce(mixed()).mockResolvedValueOnce(mixed());
      await expect(agent.sendMessage('Read a file')).rejects.toThrow(/invalid tool calls/i);
      expect(send).toHaveBeenCalledTimes(2);
      expect(agent.getTranscript().some(message => message.tool_calls?.length || message.role === 'tool')).toBe(false);
      await expect(agent.sendMessage('Next turn')).resolves.toBe('Mock response');
    });
  });

  it('saves the session when todos change outside a turn, but not when they come from it', () => {
    const save = vi.spyOn((agent as any).sessionPersistence, 'autoSave').mockResolvedValue(undefined);
    const update = (data: { todos: []; saved?: boolean }) => activityStream.emit({ id: 'todos', type: ActivityEventType.TODO_UPDATE, timestamp: 0, data });
    update({ todos: [], saved: true });
    expect(save).not.toHaveBeenCalled();
    update({ todos: [] });
    expect(save).toHaveBeenCalledOnce();
  });

  it('delivers watch output to the model without echoing it as a prompt, including on resume', async () => {
    const report = '[Background watch] completed task with private output';
    await agent.sendMessage(report, { taskWake: [{ kind: 'arrival', from: 'command', status: 'done', subject: 'npm test' }] });
    expect((mockModelClient as any).capturedMessages[0]).toContainEqual(expect.objectContaining({ content: report }));
    expect(agent.getMessages()).toContainEqual(expect.objectContaining({
      content: report, metadata: expect.objectContaining({ backgroundTaskResult: true, taskWake: true }),
    }));
    const visible = () => agent.getSession().getSnapshot().messages.map(message => message.content);
    expect(visible()).not.toContain(report);
    expect(visible()).toContain('Mock response');
    const restored = structuredClone([...agent.getMessages()]);
    agent.getSession().resume({ messages: restored, transcript: restored });
    expect(visible()).not.toContain(report);
    await agent.sendMessage(report);
    expect(visible().filter(text => text === report)).toHaveLength(1);
  });

  it('keeps hook context in model history while displaying the original user submission', async () => {
    const registry = ServiceRegistry.getInstance();
    const previous = registry.get('hook_runner');
    registry.registerInstance('hook_runner', {
      hasHooks: () => true,
      run: async () => ({ kind: 'continue', additionalContext: ['Internal project context'] }),
    } as any);
    try {
      await agent.sendMessage('Review the parser');
      const user = agent.getContextMessages().find(message => message.role === 'user');
      expect(user?.content).toBe('Review the parser\n\nInternal project context');
      expect(agent.getSession().getSnapshot().messages.find(message => message.role === 'user')?.content)
        .toBe('Review the parser');
      const restored = structuredClone([...agent.getMessages()]);
      agent.getSession().resume({ messages: restored, transcript: restored });
      expect(agent.getSession().getSnapshot().messages.find(message => message.role === 'user')?.content)
        .toBe('Review the parser');
    } finally { registry.registerInstance('hook_runner', previous as any); }
  });

  it('preserves cancellation while a submit hook is pending', async () => {
    const registry = ServiceRegistry.getInstance();
    const previous = registry.get('hook_runner');
    let release!: () => void;
    registry.registerInstance('hook_runner', {
      hasHooks: () => true,
      run: () => new Promise(resolve => {
        release = () => resolve({ kind: 'continue', additionalContext: [] });
      }),
    } as any);
    try {
      const turn = agent.sendMessage('Do not start after cancellation');
      agent.interrupt();
      release();
      await turn;
      expect(mockModelClient.send).not.toHaveBeenCalled();
      expect(agent.isProcessing()).toBe(false);
    } finally { registry.registerInstance('hook_runner', previous as any); }
  });

  it('releases idle admission without changing parent monitoring when turn-start persistence fails', async () => {
    const parent = { pauseActivityMonitoring: vi.fn(), resumeActivityMonitoring: vi.fn() };
    (agent as any).parentAgent = parent;
    vi.spyOn((agent as any).sessionPersistence, 'commitTurnStart').mockRejectedValue(new Error('disk full'));
    const inactive = vi.spyOn((agent as any).lifecycleHandler, 'notifyOllamaInactive');
    await expect(agent.sendMessage('Persist before execution')).rejects.toThrow('disk full');
    expect(parent.pauseActivityMonitoring).not.toHaveBeenCalled();
    expect(parent.resumeActivityMonitoring).not.toHaveBeenCalled();
    expect(inactive).toHaveBeenCalledOnce();
    expect(mockModelClient.send).not.toHaveBeenCalled();
    expect(agent.isProcessing()).toBe(false);
  });

  describe('a run whose completion has to be reported', () => {
    let supervisor: RunSupervisor;
    let runAgent: Agent;
    let requests: Message[][];
    const reply = (content: string, ...tools: [string, Record<string, unknown>][]) => ({
      role: 'assistant' as const, content,
      ...(tools.length && { tool_calls: tools.map(([name, args], index) => ({
        id: `call-${requests.length}-${index}`, type: 'function' as const, function: { name, arguments: args },
      })) }),
    });
    const complete: [string, Record<string, unknown>] = ['complete-objective', { summary: 'Accepted answer.' }];
    const answerWith = (...replies: ReturnType<typeof reply>[]) => {
      mockModelClient.send = vi.fn(async (messages: readonly Message[]) => {
        requests.push(structuredClone([...messages]));
        return replies[requests.length - 1] ?? reply('', complete);
      });
    };
    const provide = (name: string, service: unknown) =>
      ServiceRegistry.getInstance().registerInstance(name as never, service as never);
    const previous = new Map<string, unknown>();

    beforeEach(() => {
      requests = [];
      for (const name of ['run_supervisor', 'run_policy_manager', 'todo_manager']) {
        previous.set(name, ServiceRegistry.getInstance().get(name as never));
      }
      supervisor = new RunSupervisor();
      provide('run_supervisor', supervisor);
      provide('run_policy_manager', new RunPolicyManager({ ...DEFAULT_INTERACTIVE_RUN_POLICY, completion: 'reported' }));
      runAgent = new Agent(mockModelClient,
        new ToolManager([new CompleteObjectiveTool(activityStream), new BlockObjectiveTool(activityStream)]), activityStream,
        { config: mockConfig, isDelegatedAgent: false });
    });
    afterEach(() => { for (const [name, service] of previous) provide(name, service); });

    it.each(['The answer.', ''])('ends with an accepted completion, said as %j', async content => {
      answerWith(reply(content, complete));
      expect(await runAgent.sendMessage('Answer the question')).toBe(content || 'Accepted answer.');
      expect(requests).toHaveLength(1);
      expect(runAgent.getTurnSnapshot().state).toBe('completed');
      expect(supervisor.outcome).toMatchObject({ kind: 'completed', summary: 'Accepted answer.' });
    });

    it('goes on after a completion with an open todo', async () => {
      const todos = new TodoManager(activityStream);
      const setTodo = (status: 'in_progress' | 'completed') =>
        todos.setTodos([{ id: 'one', task: 'Test it', status }]);
      setTodo('in_progress');
      provide('todo_manager', todos);
      answerWith(reply('', complete));
      const { send } = mockModelClient;
      mockModelClient.send = vi.fn(async (...args: Parameters<typeof send>) => {
        if (requests.length === 1) setTodo('completed');
        return send(...args);
      });
      expect(await runAgent.sendMessage('Build it')).toBe('Accepted answer.');
      const results = runAgent.getMessages().filter(({ role }) => role === 'tool').map(({ content }) => content);
      expect(results).toEqual([expect.stringContaining('1 todo item(s) remain incomplete'), expect.stringContaining('accepted as complete')]);
    });

    it('ends as blocked, and makes no call that comes after the end', async () => {
      answerWith(reply('', ['block-objective', { reason: 'No access' }], complete));
      expect(await runAgent.sendMessage('Publish it')).toBe('No access');
      expect(supervisor.outcome).toEqual({ kind: 'blocked', reason: 'No access' });
      expect(runAgent.getMessages().filter(({ role }) => role === 'tool').at(-1)?.content).toContain('The run has ended');
    });

    it('names the objective at the start and after every reply that does not end it', async () => {
      answerWith(reply('I am done.'), reply('', complete), reply('I am done.'), reply('', complete));
      await runAgent.sendMessage('Build the project');
      await runAgent.sendMessage('Review it without editing files');
      expect(requests).toHaveLength(4);
      for (const [index, messages] of requests.entries()) {
        const latest = messages.findLast(({ role, content }) => role === 'system' && content.includes('Objective of this run:'))!;
        expect(latest.content).toContain(index < 2 ? 'Build the project' : 'Review it without editing files');
        expect(latest.content).toContain('Completion of an earlier run does not complete this objective');
      }
    });

    it('goes on with a fresh budget when the model calls of a turn are used up', async () => {
      const turns = (runAgent as unknown as { turnController: TurnController }).turnController;
      const renew = vi.spyOn(turns, 'rollover');
      Object.assign((turns as unknown as { limits: object }).limits, { maxModelCalls: 1 });
      answerWith(reply('Halfway.'), reply('', complete));
      expect(await runAgent.sendMessage('Build it')).toBe('Accepted answer.');
      expect(renew).toHaveBeenCalledOnce();
      expect(supervisor.outcome?.kind).toBe('completed');
    });

    it('ends as blocked when replies bring no progress', async () => {
      const turns = (runAgent as unknown as { turnController: TurnController }).turnController;
      Object.assign((turns as unknown as { limits: object }).limits, { maxCallsWithoutProgress: 2 });
      answerWith(reply('Soon.'), reply('Very soon.'));
      await runAgent.sendMessage('Build it');
      expect(requests).toHaveLength(2);
      expect(supervisor.outcome).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('no new successful tool evidence') });
    });

    it('fails with a turn that fails, so that the next message has an objective of its own', async () => {
      mockModelClient.send = vi.fn().mockRejectedValue(new Error('The model is gone'));
      await expect(runAgent.sendMessage('Build it')).rejects.toThrow('The model is gone');
      expect(supervisor.outcome).toEqual({ kind: 'failed', error: 'The model is gone' });
      answerWith(reply('', complete));
      await runAgent.sendMessage('Try again');
      expect(requests[0]!.findLast(({ content }) => content.includes('Objective of this run:'))?.content).toContain('Try again');
    });

    it('answers a background result after the end without another run', async () => {
      answerWith(reply('', complete), reply('The server stopped.'));
      await runAgent.sendMessage('Start the server');
      const wake = { taskWake: [{ kind: 'arrival' as const, from: 'command' as const, status: 'done' as const, subject: 'npm start' }] };
      expect(await runAgent.sendMessage('npm start ended', wake)).toBe('The server stopped.');
      expect(supervisor.active).toBeUndefined();
    });
  });

  describe('System Reminder Injection', () => {
    it('records terminal model errors as failed and resets on the next user turn', async () => {
      vi.mocked(mockModelClient.send).mockResolvedValueOnce({
        role: 'assistant', content: 'Provider request failed', error: true,
      });
      expect(await agent.sendMessage('Begin task')).toBe('Provider request failed');
      expect(agent.getTurnSnapshot().terminationReason).toBe('failed');

      await agent.sendMessage('Try again');
      expect(agent.getTurnSnapshot().terminationReason).toBe('completed');
    });

    const forceInternalNoProgressRecovery = (): void => {
      // Transport owns model-request stalls. Exercise the agent's bounded
      // recovery path directly so this test remains about recovery semantics,
      // independent of which subsystem detected the recoverable condition.
      (agent as any).handleActivityTimeout(121_000);
    };

    it('recovers the main agent once from an internal no-progress interruption', async () => {
      let requestCount = 0;
      mockModelClient.send = vi.fn(async (_messages: readonly Message[], options: SendOptions): Promise<LLMResponse> => {
        requestCount++;
        if (requestCount === 1) {
          await new Promise<void>(resolve => {
            options.signal!.addEventListener('abort', () => resolve(), { once: true });
          });
          return { role: 'assistant' as const, content: '', tool_calls: [], interrupted: true };
        }
        return { role: 'assistant' as const, content: 'Recovered after timeout', tool_calls: [], interrupted: false };
      });

      const result = agent.sendMessage('Do the work.');
      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledTimes(1));

      const monitor = (agent as any).activityMonitor;
      expect(monitor.isActive()).toBe(true);
      forceInternalNoProgressRecovery();

      await expect(result).resolves.toBe('Recovered after timeout');
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);
    });

    it('ends cleanly after the bounded recovery also makes no concrete progress', async () => {
      mockModelClient.send = vi.fn(async (_messages: readonly Message[], options: SendOptions): Promise<LLMResponse> => {
        await new Promise<void>(resolve => {
          options.signal!.addEventListener('abort', () => resolve(), { once: true });
        });
        return { role: 'assistant' as const, content: '', tool_calls: [], interrupted: true };
      });

      const result = agent.sendMessage('Do not hang forever.');

      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledTimes(1));
      forceInternalNoProgressRecovery();

      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledTimes(2));
      forceInternalNoProgressRecovery();

      await expect(result).resolves.toMatch(/repeatedly made no concrete progress/i);
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);
      expect(agent.isProcessing()).toBe(false);
    });

    describe('a reply the user had begun to read', () => {
      /** Streams `text`, lets `act` interrupt, then ends as an aborted request does. */
      const cutShort = (text: string, act: () => void) => async (_messages: readonly Message[], options: any): Promise<LLMResponse> => {
        options.activityStream.emit({ id: 'chunk', type: ActivityEventType.ASSISTANT_CHUNK, timestamp: 1, data: { chunk: text } });
        act();
        return { role: 'assistant' as const, content: '', interrupted: true };
      };
      const afterTools = async (): Promise<LLMResponse> => ({
        role: 'assistant' as const, content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'missing', arguments: {} } }],
      });
      const said = () => agent.getMessages()
        .filter(message => message.role !== 'system' && message.role !== 'tool' && message.content)
        .map(message => `${message.role}: ${message.content}`);

      it.each([false, true])('stays when they stop it (after tool calls: %s)', async tools => {
        const send = mockModelClient.send = vi.fn();
        if (tools) send.mockImplementationOnce(afterTools);
        send.mockImplementationOnce(cutShort('The cause is', () => agent.interrupt({ kind: 'user_cancel' })));
        await agent.sendMessage('Why?');
        expect(said()).toEqual(['user: Why?', 'assistant: The cause is']);
        expect(agent.getMessages().at(-1)).toMatchObject({ metadata: { partial: true } });
      });

      it.each([false, true])('comes before the message that redirects it (after tool calls: %s)', async tools => {
        const send = mockModelClient.send = vi.fn();
        if (tools) send.mockImplementationOnce(afterTools);
        send.mockImplementationOnce(cutShort('First, the long version', () => {
          agent.addUserInterjection('Shorter.');
          agent.interrupt({ kind: 'user_interjection' });
        })).mockResolvedValue({ role: 'assistant' as const, content: 'Cache.', tool_calls: [] });
        await agent.sendMessage('Why?');
        expect(said()).toEqual(['user: Why?', 'assistant: First, the long version', 'user: Shorter.', 'assistant: Cache.']);
      });

      it('is dropped when Ally itself cut it short', async () => {
        mockModelClient.send = vi.fn()
          .mockImplementationOnce(cutShort('loop loop loop', forceInternalNoProgressRecovery))
          .mockResolvedValue({ role: 'assistant' as const, content: 'Cache.', tool_calls: [] });
        await agent.sendMessage('Why?');
        expect(said()).not.toContain('assistant: loop loop loop');
      });
    });

    it('pauses the generation watchdog while a tool batch is running', async () => {
      let finishTools!: (results: any[]) => void;
      const toolGate = new Promise<any[]>(resolve => { finishTools = resolve; });
      (agent as any).toolOrchestrator.executeToolCalls = vi.fn(() => toolGate);
      const monitor = (agent as any).activityMonitor;
      monitor.start();
      const context = (agent as any).buildResponseContext({});

      const execution = context.executeToolCalls([], []);
      expect(monitor.isActive()).toBe(false);

      finishTools([]);
      await expect(execution).resolves.toEqual([]);
      expect(monitor.isActive()).toBe(true);
      monitor.stop();
    });

    it('resets transient loop detection at a model transport retry boundary', () => {
      activityStream.emit({
        id: 'abandoned-thought',
        type: ActivityEventType.THOUGHT_CHUNK,
        timestamp: Date.now(),
        data: { chunk: 'abandoned attempt' },
      });
      expect((agent as any).loopDetector.getThinkingAccumulatedLength()).toBeGreaterThan(0);

      activityStream.emit({
        id: 'retry-boundary',
        type: ActivityEventType.MODEL_STREAM_RESET,
        timestamp: Date.now(),
        data: { reason: 'Stream timeout', attempt: 1 },
      });

      expect((agent as any).loopDetector.getThinkingAccumulatedLength()).toBe(0);
    });

    it('pauses the foreground watchdog during semantic compaction', async () => {
      let finishCompaction!: (compacted: boolean) => void;
      const compactionGate = new Promise<boolean>(resolve => { finishCompaction = resolve; });
      (agent as any).agentCompactor.checkAndPerformAutoCompaction = vi.fn(() => compactionGate);
      const monitor = (agent as any).activityMonitor;
      monitor.start();
      monitor.lastActivityTime = Date.now() - 60_000;

      const checking = (agent as any).checkAutoCompaction();
      await vi.waitFor(() => expect(monitor.isActive()).toBe(false));

      finishCompaction(true);
      await checking;

      expect(monitor.isActive()).toBe(true);
      expect(monitor.getElapsedTime()).toBeLessThan(1_000);
      monitor.stop();
    });

    it.each(['manual', 'automatic'] as const)('retries %s compaction after interjections with a fresh signal', async mode => {
      const compactor = (agent as any).agentCompactor;
      const interruptions = (agent as any).interruptionManager;
      const signals: AbortSignal[] = [];
      const attempt = vi.fn(async (context: { signal: AbortSignal }) => {
        signals.push(context.signal);
        expect(context.signal.aborted).toBe(false);
        if (signals.length < 3) {
          agent.addUserInterjection(`Requirement ${signals.length}`);
          interruptions.interrupt({ kind: 'user_interjection' });
          throw new Error('reduction interrupted');
        }
        return true;
      });
      compactor.checkAndPerformAutoCompaction = vi.fn((context: { signal: AbortSignal }) => attempt(context));
      compactor.compactAndApply = attempt;
      const monitor = (agent as any).activityMonitor;
      monitor.start();
      try {
        if (mode === 'manual') await agent.compactCurrentConversation();
        else await (agent as any).checkAutoCompaction();
        expect(attempt).toHaveBeenCalledTimes(3);
        expect(compactor.checkAndPerformAutoCompaction).toHaveBeenCalledTimes(mode === 'automatic' ? 1 : 0);
        expect(new Set(signals).size).toBe(3);
        expect(signals.map(signal => signal.aborted)).toEqual([true, true, false]);
        expect(interruptions.getCause()).toBeNull();
        expect(monitor.isActive()).toBe(true);
      } finally { monitor.stop(); }
    });

    it.each(['manual', 'automatic'] as const)('does not retry %s compaction after explicit cancellation', async mode => {
      const compactor = (agent as any).agentCompactor;
      const attempt = vi.fn(async () => {
        expect((agent as any).activityMonitor.isActive()).toBe(false);
        (agent as any).interruptionManager.interrupt({ kind: 'user_cancel' });
        throw new Error('cancelled reduction');
      });
      compactor.checkAndPerformAutoCompaction = attempt;
      compactor.compactAndApply = attempt;
      const monitor = (agent as any).activityMonitor;
      monitor.start();
      try {
        const compaction = mode === 'manual'
          ? agent.compactCurrentConversation()
          : (agent as any).checkAutoCompaction();
        await expect(compaction).rejects.toThrow('cancelled reduction');
        expect(attempt).toHaveBeenCalledOnce();
        expect((agent as any).interruptionManager.getCause()).toEqual({ kind: 'user_cancel' });
      } finally { monitor.stop(); }
    });

    it.each(['manual', 'automatic'] as const)('propagates %s compaction failures without retrying', async mode => {
      const compactor = (agent as any).agentCompactor;
      const failure = new Error('checkpoint storage failed');
      const attempt = vi.fn().mockRejectedValue(failure);
      compactor.checkAndPerformAutoCompaction = attempt;
      compactor.compactAndApply = attempt;
      const compaction = mode === 'manual'
        ? agent.compactCurrentConversation()
        : (agent as any).checkAutoCompaction();
      await expect(compaction).rejects.toBe(failure);
      expect(attempt).toHaveBeenCalledOnce();
      expect((agent as any).activityMonitor.isActive()).toBe(false);
    });

    it('replenishes internal recovery only after sustained successful tool batches', () => {
      const context = (agent as any).buildResponseContext({});
      const call = {
        id: 'call-1',
        type: 'function',
        function: { name: 'read', arguments: { file_path: '/repo/file.ts' } },
      };

      (agent as any).invocationState.recoveryAttempts = 1;
      context.recordToolCalls([call], [{ success: false, error: 'not found' }]);
      expect((agent as any).invocationState.recoveryAttempts).toBe(1);

      context.recordToolCalls([call], [{ success: true, error: '', content: 'source' }]);
      expect((agent as any).invocationState.recoveryAttempts).toBe(1);
      expect((agent as any).invocationState.recoverySuccessStreak).toBe(1);

      context.recordToolCalls([call], [{ success: true, error: '', content: 'changed source' }]);
      expect((agent as any).invocationState.recoveryAttempts).toBe(0);
      expect((agent as any).invocationState.recoverySuccessStreak).toBe(0);
    });

    it('does not replenish recovery across a failed or mixed-result batch', () => {
      const context = (agent as any).buildResponseContext({});
      const call = {
        id: 'call-1',
        type: 'function',
        function: { name: 'bash', arguments: { command: 'check' } },
      };
      (agent as any).invocationState.recoveryAttempts = 1;

      context.recordToolCalls([call], [{ success: true }]);
      context.recordToolCalls([call, { ...call, id: 'call-2' }], [
        { success: true },
        { success: false, error: 'failed' },
      ]);
      context.recordToolCalls([call], [{ success: true, content: 'new verification output' }]);

      expect((agent as any).invocationState.recoveryAttempts).toBe(1);
      expect((agent as any).invocationState.recoverySuccessStreak).toBe(1);
    });

    it('routes an exact repeated tool failure through bounded recovery', async () => {
      const call = {
        id: 'call-3',
        type: 'function' as const,
        function: { name: 'apply-patch', arguments: { patch: 'unchanged patch' } },
      };
      const context = (agent as any).buildResponseContext({});
      context.detectCycles = vi.fn()
        .mockReturnValue(new Map([[call.id, {
          toolName: call.function.name,
          count: 3,
          isValidRepeat: false,
          issueType: 'exact_duplicate',
          severity: 'high',
          metadata: { priorFailureCount: 2, failureThreshold: 3 },
        }]]));
      context.detectRecordedFailures = vi.fn(() => new Map([[call.id, {
          toolName: call.function.name,
          count: 3,
          isValidRepeat: false,
          issueType: 'exact_duplicate',
          severity: 'high',
          metadata: { failureCount: 3, failureThreshold: 3 },
        }]]));
      context.executeToolCalls = vi.fn(async () => [{ success: false, error: 'hunk not found' }]);

      const result = await (agent as any).responseProcessor.processToolResponse(
        { role: 'assistant' as const, content: '', tool_calls: [call] },
        [call],
        context,
      );

      expect(result).toBe('');
      expect((agent as any).interruptionManager.getCause()).toEqual({
        kind: 'tool_loop',
        reason: 'apply-patch failed repeatedly (3 attempts)',
      });
      expect(mockModelClient.send).not.toHaveBeenCalled();
    });

    it('does not stop repeated successful stateful tool calls', async () => {
      const call = {
        id: 'call-3',
        type: 'function' as const,
        function: { name: 'bash', arguments: { command: 'poll-job' } },
      };
      const context = (agent as any).buildResponseContext({});
      context.detectCycles = vi.fn(() => new Map([[call.id, {
        toolName: call.function.name,
        count: 3,
        isValidRepeat: false,
        issueType: 'exact_duplicate',
        severity: 'high',
        metadata: { priorFailureCount: 0, failureThreshold: 3 },
      }]]));
      context.detectRecordedFailures = vi.fn(() => new Map());
      context.executeToolCalls = vi.fn(async () => [{ success: true, content: 'still running' }]);

      const result = await (agent as any).responseProcessor.processToolResponse(
        { role: 'assistant' as const, content: '', tool_calls: [call] },
        [call],
        context,
      );

      expect(result).toBe('Mock response');
      expect((agent as any).interruptionManager.getCause()).toBeNull();
      expect(mockModelClient.send).toHaveBeenCalledOnce();
    });

    it('routes repeated failures from one mixed-result tool batch through recovery', async () => {
      const calls = ['run-tests', 'edit-one', 'run-tests', 'edit-two', 'run-tests']
        .map((command, index) => ({
          id: `call-${index}`,
          type: 'function' as const,
          function: { name: 'bash', arguments: { command } },
        }));
      const context = (agent as any).buildResponseContext({});
      context.executeToolCalls = vi.fn(async () => [
        { success: false, error: 'failed' },
        { success: true, content: 'edited' },
        { success: false, error: 'failed' },
        { success: true, content: 'edited' },
        { success: false, error: 'failed' },
      ]);

      const result = await (agent as any).responseProcessor.processToolResponse(
        { role: 'assistant' as const, content: '', tool_calls: calls },
        calls,
        context,
      );

      expect(result).toBe('');
      expect((agent as any).interruptionManager.getCause()).toEqual({
        kind: 'tool_loop',
        reason: 'bash failed repeatedly (3 attempts)',
      });
      expect(mockModelClient.send).not.toHaveBeenCalled();
    });

    it('treats a user interjection as a fresh recovery opportunity', () => {
      const resetTextDetectors = vi.spyOn((agent as any).loopDetector, 'resetTextDetectors');
      const registrySpy = vi.spyOn(ServiceRegistry, 'getInstance').mockReturnValue({
        get: (name: string) => name === 'todo_manager'
          ? { getTodos: () => [{ id: 'prior-todo', status: 'in_progress' }] }
          : null,
      } as any);
      (agent as any).invocationState.recoveryAttempts = 1;
      (agent as any).invocationState.unfinishedWorkContinuations = 3;

      try {
        agent.addUserInterjection('also use port 5174');

        expect((agent as any).invocationState.recoveryAttempts).toBe(0);
        expect((agent as any).invocationState.unfinishedWorkContinuations).toBe(0);
        expect((agent as any).invocationState.todoBaselineIds).toEqual(['prior-todo']);
        expect(resetTextDetectors).toHaveBeenCalledOnce();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it('publishes recovery exhaustion as a visible assistant completion', async () => {
      const events: any[] = [];
      activityStream.subscribe('*', event => events.push(event));
      (agent as any).invocationState.recoveryAttempts = AGENT_CONFIG.MAX_AUTOMATIC_RECOVERY_ATTEMPTS;

      const result = await (agent as any).continueAfterRecovery(
        { kind: 'thinking_loop', reason: 'confirmed mechanical repetition' },
        {},
      );

      expect(result).toContain('I stopped because model generation repeatedly made no concrete progress');
      const completion = events.find(event => event.type === ActivityEventType.ASSISTANT_MESSAGE_COMPLETE);
      expect(completion?.data.content).toBe(result);
    });

    it('recovers an internally stopped generation without ending the turn as interrupted', async () => {
      const events: any[] = [];
      activityStream.subscribe('*', event => events.push(event));

      let requestCount = 0;
      mockModelClient.send = vi.fn(async (_messages: readonly Message[], options: SendOptions): Promise<LLMResponse> => {
        requestCount++;
        if (requestCount === 1) {
          await new Promise<void>(resolve => {
            options.signal!.addEventListener('abort', () => resolve(), { once: true });
          });
          return { role: 'assistant' as const, content: '', tool_calls: [], interrupted: true };
        }
        return { role: 'assistant' as const, content: 'Recovered response', tool_calls: [], interrupted: false };
      });

      const resultPromise = agent.sendMessage('Take your time reasoning about this.');
      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledTimes(1));

      (agent as any).interruptForRecovery('[TEST_RECOVERY]', {
        kind: 'thinking_loop',
        reason: 'confirmed mechanical repetition',
      });

      await expect(resultPromise).resolves.toBe('Recovered response');
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);

      const endEvents = events.filter(event => event.type === ActivityEventType.AGENT_END);
      expect(endEvents).toHaveLength(1);
      expect(endEvents[0].data.interrupted).toBe(false);
    });

    it('should inject system reminder after interruption', async () => {
      // Mark next response as interrupted before sending
      (mockModelClient as any).setNextResponseInterrupted(true);

      // Send a message that will receive an interrupted response
      const result = await agent.sendMessage('First message');

      // Verify the result indicates interruption
      expect(result.toLowerCase()).toContain('interrupted');

      // Send a new message after interruption
      await agent.sendMessage('What did you try to do?');

      // Get the messages that were sent to the model
      const capturedMessages = (mockModelClient as any).capturedMessages;
      expect(capturedMessages.length).toBeGreaterThan(0);

      // The last call should include the system reminder
      const lastCall = capturedMessages[capturedMessages.length - 1];
      const systemReminderMessage = lastCall.find((msg: Message) =>
        msg.role === 'system' && msg.content.includes('<system-reminder>')
      );

      expect(systemReminderMessage).toBeDefined();
      expect(systemReminderMessage?.content).toContain('User interrupted');
      expect(systemReminderMessage?.content).toContain('Prioritize answering their new prompt');
    });

    it('should remove system reminder after LLM responds', async () => {
      // Simulate interruption by having the LLM return an interrupted response
      (mockModelClient as any).setNextResponseInterrupted(true);
      await agent.sendMessage('First message');

      // Send new message (this should inject the reminder)
      await agent.sendMessage('Second message');

      // Get conversation history
      const messages = agent.getMessages();

      // System reminder should NOT be in the conversation history
      const hasSystemReminder = messages.some(
        msg => msg.role === 'system' && msg.content.includes('<system-reminder>')
      );
      expect(hasSystemReminder).toBe(false);
    });

    it('should not inject system reminder when not interrupted', async () => {
      // Send a normal message (no interruption)
      await agent.sendMessage('Normal message');

      // Get the messages sent to the model
      const capturedMessages = (mockModelClient as any).capturedMessages;
      const lastCall = capturedMessages[capturedMessages.length - 1];

      // Should NOT contain the interruption reminder. (A trailing dynamic-context
      // system-reminder is always sent — that's the KV-cache prefix design — so we
      // assert specifically on the interruption reminder's distinctive text.)
      const hasSystemReminder = lastCall.some((msg: Message) =>
        msg.role === 'system' && msg.content.includes('User interrupted')
      );
      expect(hasSystemReminder).toBe(false);
    });

    it('should only inject reminder once after interruption', async () => {
      // Simulate interruption by having the LLM return an interrupted response
      (mockModelClient as any).setNextResponseInterrupted(true);
      await agent.sendMessage('First message');

      // Send first message after interruption (should inject reminder)
      await agent.sendMessage('Second message');

      // Clear captured messages
      (mockModelClient as any).capturedMessages.length = 0;

      // Send another message (should NOT inject reminder again)
      await agent.sendMessage('Third message');

      const capturedMessages = (mockModelClient as any).capturedMessages;
      const lastCall = capturedMessages[capturedMessages.length - 1];

      // Should NOT contain the interruption reminder again (asserts on its
      // distinctive text, since the trailing dynamic-context reminder is always sent).
      const hasSystemReminder = lastCall.some((msg: Message) =>
        msg.role === 'system' && msg.content.includes('User interrupted')
      );
      expect(hasSystemReminder).toBe(false);
    });

    it('should handle multiple interruptions correctly', async () => {
      // First interruption - simulate by having LLM return interrupted response
      (mockModelClient as any).setNextResponseInterrupted(true);
      await agent.sendMessage('First message');

      // First message after interruption
      await agent.sendMessage('Second message');

      // Second interruption - simulate again
      (mockModelClient as any).setNextResponseInterrupted(true);
      await agent.sendMessage('Third message');

      // Clear captured messages to focus on this call
      (mockModelClient as any).capturedMessages.length = 0;

      // Message after second interruption (should inject reminder)
      await agent.sendMessage('Fourth message');

      const capturedMessages = (mockModelClient as any).capturedMessages;
      const lastCall = capturedMessages[capturedMessages.length - 1];

      // Should contain system reminder after second interruption
      const hasSystemReminder = lastCall.some((msg: Message) =>
        msg.role === 'system' && msg.content.includes('<system-reminder>')
      );
      expect(hasSystemReminder).toBe(true);
    });
  });

  describe('Turn admission', () => {
    it('keeps the watchdog armed when an interjection replaces an active model request', async () => {
      let requestCount = 0;
      let continuationWatchdogActive = false;
      mockModelClient.send = vi.fn(async (_messages: readonly Message[], options: SendOptions) => {
        requestCount++;
        if (requestCount === 1) {
          await new Promise<void>(resolve => {
            options.signal!.addEventListener('abort', () => resolve(), { once: true });
          });
          return { role: 'assistant' as const, content: '', tool_calls: [], interrupted: true };
        }
        continuationWatchdogActive = (agent as any).activityMonitor.isActive();
        return { role: 'assistant' as const, content: 'continued', tool_calls: [], interrupted: false };
      });

      const result = agent.sendMessage('begin');
      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledOnce());

      agent.addUserInterjection('adjust the implementation');
      agent.interrupt({ kind: 'user_interjection' });

      await expect(result).resolves.toBe('continued');
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);
      expect(continuationWatchdogActive).toBe(true);
    });

    it('continues a queued interjection by releasing a passive wait', async () => {
      const waitStream = new ActivityStream();
      const waitTool = new WaitTool(waitStream);
      let waitSignal: AbortSignal | undefined;
      vi.spyOn(waitTool as any, 'executeImpl').mockImplementation(
        async (...args) => {
          waitSignal = (args[4] as ToolExecutionContext).turnInterruptionSignal;
          await new Promise<void>((resolve) => {
            if (waitSignal?.aborted) resolve();
            else waitSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { success: true, error: '', content: 'Wait interrupted by user; task still running.' };
        },
      );
      const waitingAgent = new Agent(
        mockModelClient,
        new ToolManager([waitTool]),
        waitStream,
        { config: mockConfig, isDelegatedAgent: false },
      );
      let continuationWatchdogActive = false;
      mockModelClient.send = vi.fn()
        .mockResolvedValueOnce({
          role: 'assistant' as const, content: '',
          tool_calls: [{
            id: 'wait-1',
            type: 'function',
            function: { name: 'wait', arguments: { all: true } },
          }],
          interrupted: false,
        })
        .mockImplementationOnce(async () => {
          continuationWatchdogActive = (waitingAgent as any).activityMonitor.isActive();
          return {
            role: 'assistant' as const, content: 'continued with the new instruction',
            tool_calls: [],
            interrupted: false,
          };
        });

      const result = waitingAgent.sendMessage('start background work and wait');
      await vi.waitFor(() => expect(waitSignal).toBeInstanceOf(AbortSignal));

      waitingAgent.addUserInterjection('work on documentation while it runs');
      waitingAgent.interrupt({ kind: 'user_interjection' });

      await expect(result).resolves.toBe('continued with the new instruction');
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);
      expect((mockModelClient.send as any).mock.calls[1][0]).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: 'work on documentation while it runs',
          metadata: expect.objectContaining({ isInterjection: true }),
        }),
      ]));
      expect(waitingAgent.getTurnSnapshot().terminationReason).toBe('completed');
      expect(continuationWatchdogActive).toBe(true);
    });

    it('claims the whole turn synchronously and rejects concurrent sendMessage calls', async () => {
      let release!: (response: LLMResponse) => void;
      mockModelClient.send = vi.fn(() => new Promise<LLMResponse>(resolve => {
        release = resolve;
      }));

      const first = agent.sendMessage('first');

      expect(agent.isProcessing()).toBe(true);
      await expect(agent.sendMessage('second')).rejects.toThrow(/already processing a turn/i);

      await vi.waitFor(() => expect(mockModelClient.send).toHaveBeenCalledOnce());
      release({ role: 'assistant' as const, content: 'done', tool_calls: [], interrupted: false });
      await expect(first).resolves.toBe('done');
      expect(agent.isProcessing()).toBe(false);
    });

    it('continues a user interjection that arrives during finalization', async () => {
      let releaseFinalization!: () => void;
      const finalizationGate = new Promise<void>(resolve => {
        releaseFinalization = resolve;
      });
      (agent as any).lifecycleHandler.handlePostResponse = vi.fn()
        .mockImplementationOnce(() => finalizationGate)
        .mockResolvedValue(undefined);
      let continuationWatchdogActive = false;
      mockModelClient.send = vi.fn()
        .mockResolvedValueOnce({ role: 'assistant' as const, content: 'initial', tool_calls: [], interrupted: false })
        .mockImplementationOnce(async () => {
          continuationWatchdogActive = (agent as any).activityMonitor.isActive();
          return { role: 'assistant' as const, content: 'after interjection', tool_calls: [], interrupted: false };
        });

      const result = agent.sendMessage('start');
      await vi.waitFor(() => {
        expect((agent as any).lifecycleHandler.handlePostResponse).toHaveBeenCalledOnce();
      });

      agent.addUserInterjection('change direction');
      agent.interrupt({ kind: 'user_interjection' });
      releaseFinalization();

      await expect(result).resolves.toBe('after interjection');
      expect(mockModelClient.send).toHaveBeenCalledTimes(2);
      expect(continuationWatchdogActive).toBe(true);
      expect(agent.isProcessing()).toBe(false);
    });

    it('queues an interjection through compaction and continues the same turn', async () => {
      const compactor = (agent as any).agentCompactor;
      compactor.checkAndPerformAutoCompaction = vi.fn()
        .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Compaction interrupted during checkpoint reduction')), {
            once: true,
          });
        }));
      compactor.compactAndApply = vi.fn().mockResolvedValue({});
      mockModelClient.send = vi.fn()
        .mockResolvedValue({ role: 'assistant' as const, content: 'continued after queued input', tool_calls: [], interrupted: false });

      const result = agent.sendMessage('start');
      await vi.waitFor(() => expect(compactor.checkAndPerformAutoCompaction).toHaveBeenCalledOnce());

      agent.addUserInterjection('use a different endpoint');
      agent.interrupt({ kind: 'user_interjection' });

      await expect(result).resolves.toBe('continued after queued input');
      expect(compactor.checkAndPerformAutoCompaction).toHaveBeenCalledOnce();
      expect(compactor.compactAndApply).toHaveBeenCalledOnce();
      expect(compactor.compactAndApply).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'pre-turn' }),
        expect.objectContaining({ trigger: 'automatic', phase: 'pre-turn' }),
      );
      expect(mockModelClient.send).toHaveBeenCalledOnce();
      expect((mockModelClient.send as any).mock.calls[0][0]).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: 'use a different endpoint',
          metadata: expect.objectContaining({ isInterjection: true }),
        }),
      ]));
      expect(agent.getTurnSnapshot().terminationReason).toBe('completed');
      expect(agent.isProcessing()).toBe(false);
    });
  });

  describe('Isolated Context Tracking', () => {
    it('streams specialized-agent requests on their scoped activity stream', async () => {
      const specializedStream = new ActivityStream();
      const specializedAgent = new Agent(mockModelClient, toolManager, specializedStream, {
        config: mockConfig,
        isDelegatedAgent: true,
        baseAgentPrompt: 'Base prompt',
        taskPrompt: 'Task prompt',
      });

      await specializedAgent.sendMessage('Do delegated work');

      expect(mockModelClient.send).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          stream: true,
          activityStream: specializedStream,
        }),
      );
    });

    it('should have its own TokenManager instance', () => {
      const tokenManager = agent.getTokenManager();
      expect(tokenManager).toBeDefined();
      expect(typeof tokenManager.getContextUsagePercentage).toBe('function');
      expect(typeof tokenManager.updateTokenCount).toBe('function');
    });

    it('should have separate TokenManagers for different agents', () => {
      // Create a second agent
      const agent2 = new Agent(mockModelClient, toolManager, activityStream, {
        config: mockConfig,
        isDelegatedAgent: false,
      });

      const tokenManager1 = agent.getTokenManager();
      const tokenManager2 = agent2.getTokenManager();

      // Should be different instances
      expect(tokenManager1).not.toBe(tokenManager2);
    });

    it('should track context independently for each agent', async () => {
      // Create two agents
      const agent1 = new Agent(mockModelClient, toolManager, activityStream, {
        config: mockConfig,
        isDelegatedAgent: false,
      });

      const agent2 = new Agent(mockModelClient, toolManager, activityStream, {
        config: mockConfig,
        isDelegatedAgent: false,
      });

      // Send different messages to both agents to create different context states
      await agent1.sendMessage('test');
      await agent2.sendMessage('test message with more content to use different amount of tokens');

      // Verify they have separate token managers
      const tm1 = agent1.getTokenManager();
      const tm2 = agent2.getTokenManager();
      expect(tm1).not.toBe(tm2);
    });

    it('should maintain separate context when creating delegated agents', () => {
      // Create a delegated agent (like AgentTool does)
      const specializedAgent = new Agent(mockModelClient, toolManager, activityStream, {
        config: mockConfig,
        isDelegatedAgent: true,
        baseAgentPrompt: 'Base prompt',
        taskPrompt: 'Task prompt',
      });

      const mainTokenManager = agent.getTokenManager();
      const specializedTokenManager = specializedAgent.getTokenManager();

      // Should have different TokenManager instances
      expect(mainTokenManager).not.toBe(specializedTokenManager);

      // Both should start with similar low usage (just system prompt)
      const mainUsage = mainTokenManager.getContextUsagePercentage();
      const specializedUsage = specializedTokenManager.getContextUsagePercentage();

      // Both should be low and close to each other (within 5%)
      expect(mainUsage).toBeLessThan(10);
      expect(specializedUsage).toBeLessThan(10);
    });
  });

  describe('unfinished work completion gate', () => {
    it('continues once when a main agent returns progress prose with unfinished todos', async () => {
      const registrySpy = vi
        .spyOn(ServiceRegistry, 'getInstance')
        .mockReturnValue({
          get: (name: string) => name === 'todo_manager'
            ? { getTodos: () => [{ id: 'todo-1', task: 'Implement feature', status: 'in_progress' }] }
            : null,
        } as any);
      let continuationMessages: Message[] = [];
      const continuation = vi
        .spyOn(agent as any, 'getLLMResponse')
        .mockImplementation(async () => {
          continuationMessages = [...(agent as any).conversationManager.getMessages()];
          return { role: 'assistant' as const, content: 'I need a user decision to proceed.', tool_calls: [] };
        });

      try {
        const result = await (agent as any).processLLMResponse(
          { role: 'assistant' as const, content: 'Next I will implement the feature.', tool_calls: [] },
          {}
        );

        expect(result).toBe('I need a user decision to proceed.');
        expect(continuation).toHaveBeenCalledTimes(1);
        expect(continuationMessages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'system',
              content: expect.stringContaining('unfinished todos'),
            }),
          ])
        );
      } finally {
        registrySpy.mockRestore();
      }
    });

    it('accepts a text response when every todo is complete', async () => {
      const registrySpy = vi
        .spyOn(ServiceRegistry, 'getInstance')
        .mockReturnValue({
          get: (name: string) => name === 'todo_manager'
            ? { getTodos: () => [{ id: 'todo-1', task: 'Done', status: 'completed' }] }
            : null,
        } as any);
      const continuation = vi.spyOn(agent as any, 'getLLMResponse');

      try {
        await expect((agent as any).processLLMResponse(
          { role: 'assistant' as const, content: 'All work is complete.', tool_calls: [] },
          {}
        )).resolves.toBe('All work is complete.');
        expect(continuation).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it('does not force a new instruction to continue stale todos', async () => {
      const registrySpy = vi
        .spyOn(ServiceRegistry, 'getInstance')
        .mockReturnValue({
          get: (name: string) => name === 'todo_manager'
            ? { getTodos: () => [{ id: 'stale-1', task: 'Prior objective', status: 'in_progress' }] }
            : null,
        } as any);
      const continuation = vi.spyOn(agent as any, 'getLLMResponse');
      (agent as any).invocationState.todoBaselineIds = ['stale-1'];

      try {
        await expect((agent as any).processLLMResponse(
          { role: 'assistant' as const, content: 'The requested audit is complete.', tool_calls: [] },
          {}
        )).resolves.toBe('The requested audit is complete.');
        expect(continuation).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it('still enforces todos created after the current instruction', async () => {
      const registrySpy = vi
        .spyOn(ServiceRegistry, 'getInstance')
        .mockReturnValue({
          get: (name: string) => name === 'todo_manager'
            ? { getTodos: () => [
                { id: 'stale-1', task: 'Prior objective', status: 'in_progress' },
                { id: 'current-1', task: 'Current objective', status: 'pending' },
              ] }
            : null,
        } as any);
      const continuation = vi
        .spyOn(agent as any, 'getLLMResponse')
        .mockResolvedValue({ role: 'assistant' as const, content: 'Current work continued.', tool_calls: [] });
      (agent as any).invocationState.todoBaselineIds = ['stale-1'];

      try {
        await expect((agent as any).processLLMResponse(
          { role: 'assistant' as const, content: 'Progress update.', tool_calls: [] },
          {}
        )).resolves.toBe('Current work continued.');
        expect(continuation).toHaveBeenCalledOnce();
      } finally {
        registrySpy.mockRestore();
      }
    });
  });
});
