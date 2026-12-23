import { describe, expect, it, vi } from 'vitest';
import type { ToolManager } from '@tools/ToolManager.js';
import { ActivityEventType, type ActivityEvent, type Message } from '@shared/index.js';
import type { Mention } from '../../ui/prompt/parsePrompt.js';
import { ActivityStream } from '../ActivityStream.js';
import { ConversationViewStore } from '../ConversationViewStore.js';
import { UserToolRunner, type UserToolTarget } from '../UserToolRunner.js';

const ok = (content: string) => ({ success: true, content, error: '' });
const failed = { success: false, content: '', error: 'ENOENT: no such file', error_type: 'file_not_found' };
const mention = (path: string, kind: Mention['kind'] = 'file'): Mention => ({ path, kind, start: 0, end: 0 });
const { signal } = new AbortController();

function setup(executeTool = vi.fn(async (..._args: any[]): Promise<any> => ok('hi')), tool: object | undefined = { visibleInChat: true }) {
  const recorded: Message[] = [];
  const events: ActivityEvent[] = [];
  const activityStream = new ActivityStream();
  activityStream.subscribe('*', event => events.push(event));
  const view = new ConversationViewStore(activityStream, () => recorded, () => []);
  const add = (message: Message) => { recorded.push(message); view.refresh(); };
  const agent = {
    addMessage: vi.fn(add),
    recordTogether: vi.fn(async (messages: Message[]) => messages.forEach(add)),
    getSession: () => view,
    getToolManager: () => ({ getTool: () => tool, executeTool }) as unknown as ToolManager,
    getAgentName: () => 'main',
    getInstanceId: () => 'agent-1',
    getScopedRegistry: () => 'scope',
  };
  const runner = new UserToolRunner({ agent, activityStream } as unknown as UserToolTarget);
  return { runner, agent, recorded, events, view, executeTool, types: () => events.map(({ type }) => type) };
}

const LIFECYCLE = [ActivityEventType.TOOL_CALL_START, ActivityEventType.TOOL_EXECUTION_START, ActivityEventType.TOOL_CALL_END];

describe('a command after !', () => {
  it('is recorded as what was typed, a call and its result, together', async () => {
    const { runner, agent, recorded } = setup();
    await runner.runCommand('echo hi', '!echo hi', signal);
    expect(agent.recordTogether).toHaveBeenCalledOnce();
    expect(agent.addMessage).not.toHaveBeenCalled();
    expect(recorded.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool']);
    const [typed, call, result] = recorded;
    expect(typed!.content).toBe('!echo hi');
    expect(call!.tool_calls![0]!.function).toEqual({ name: 'bash', arguments: { command: 'echo hi' } });
    expect(result).toMatchObject({ name: 'bash', tool_call_id: call!.tool_calls![0]!.id, content: expect.stringContaining('hi') });
  });

  it('is in view from the start, once, and above its call', async () => {
    let finish!: (result: unknown) => void;
    const { runner, view } = setup(vi.fn(() => new Promise(resolve => { finish = resolve; })));
    const typed = () => view.getSnapshot().messages.filter(({ role }) => role === 'user').map(({ content }) => content);
    const run = runner.runCommand('sleep 5', '!sleep 5', signal);
    expect(typed()).toEqual(['!sleep 5']);
    finish(ok(''));
    await run;
    expect(typed()).toEqual(['!sleep 5']);
    expect(view.getSnapshot().messages[0]!.role).toBe('user');
  });

  it('keeps its output after it is recorded, marked as the command of a person', async () => {
    const { runner, recorded } = setup(vi.fn(async () => ({ ...ok('model view'), display_content: 'user view' })));
    await runner.runCommand('ls', '!ls', signal);
    const id = recorded[1]!.tool_calls![0]!.id;
    expect(recorded[1]!.metadata!.tool_context![id]).toMatchObject({ userCommand: true });
    expect(recorded[2]!.metadata).toMatchObject({
      tool_status: { [id]: 'success' },
      tool_result: { [id]: { content: 'model view', display_content: 'user view' } },
    });
    // What only a person should see is not told to the model.
    expect(recorded[2]!.content).toContain('model view');
    expect(recorded[2]!.content).not.toContain('user view');
  });

  it('runs as the user, in the scope of the agent, without a word about that in view', async () => {
    const { runner, recorded, events, executeTool } = setup();
    await runner.runCommand('echo hi', '!echo hi', signal);
    const [name, args, id, isRetry, passed, isUserInitiated, isContextFile, agentName, context] = executeTool.mock.calls[0]!;
    expect({ name, args, isRetry, isUserInitiated, isContextFile, agentName }).toEqual({
      name: 'bash', args: { command: 'echo hi', description: 'Execute user command' },
      isRetry: false, isUserInitiated: true, isContextFile: false, agentName: 'main',
    });
    expect(id).toBe(recorded[1]!.tool_calls![0]!.id);
    expect(passed).toBe(signal);
    expect(context).toEqual({ registryScope: 'scope', agentId: 'agent-1', agentName: 'main' });
    expect(events[0]!.data).toMatchObject({ arguments: { command: 'echo hi' }, userCommand: true });
  });

  it('is stopped by its signal and still recorded', async () => {
    const controller = new AbortController();
    const { runner, recorded } = setup(vi.fn(async (...args: any[]) => {
      await new Promise(resolve => (args[4] as AbortSignal).addEventListener('abort', resolve, { once: true }));
      return { success: false, content: '', error: 'Canceled', error_type: 'interrupted' };
    }));
    const run = runner.runCommand('sleep 30', '!sleep 30', controller.signal);
    controller.abort();
    await run;
    expect(recorded.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool']);
    expect(recorded[2]!.is_error).toBe(true);
  });
});

describe('what a message mentions', () => {
  it('is read one file at a time, and directories are shown in one tree', async () => {
    const { runner, recorded } = setup(vi.fn(async () => ok('body')));
    await runner.attach([mention('a.ts'), mention('src', 'directory'), mention('b.ts'), mention('a.ts'), mention('test', 'directory')], signal);
    expect(recorded.map(({ role }) => role)).toEqual(['assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool']);
    const calls = recorded.flatMap(message => message.tool_calls ?? []);
    expect(calls.map(call => call.function)).toEqual([
      { name: 'read', arguments: { file_path: 'a.ts' } },
      { name: 'read', arguments: { file_path: 'b.ts' } },
      { name: 'tree', arguments: { paths: ['src', 'test'] } },
    ]);
    expect(recorded.flatMap(message => message.tool_call_id ?? [])).toEqual(calls.map(({ id }) => id));
  });

  it('reads an image like any file, for a model that cannot see it', async () => {
    const { runner, executeTool } = setup();
    await runner.attach([mention('shot.png', 'image')], signal);
    expect(executeTool.mock.calls.map(([name, args]) => [name, args.file_path])).toEqual([['read', 'shot.png']]);
  });

  it('stops at an interrupt and never starts later reads', async () => {
    const controller = new AbortController();
    const { runner, recorded, executeTool } = setup(vi.fn(async () => {
      controller.abort();
      return { success: false, content: '', error: 'Canceled', error_type: 'interrupted' };
    }));
    await runner.attach([mention('first.ts'), mention('never.ts')], controller.signal);
    expect(executeTool).toHaveBeenCalledOnce();
    expect(recorded.map(({ role }) => role)).toEqual(['assistant', 'tool']);
  });
});

describe('every run', () => {
  it('is shown from start to end under one id', async () => {
    const { runner, recorded, events, types } = setup(undefined, {
      visibleInChat: false, isTransparentWrapper: true, shouldCollapse: true, hideOutput: true,
    });
    await runner.attach([mention('a.ts')], signal);
    expect(types()).toEqual(LIFECYCLE);
    expect(new Set(events.map(({ id }) => id))).toEqual(new Set([recorded[0]!.tool_calls![0]!.id]));
    expect(events[0]!.data).toMatchObject({ visibleInChat: false, isTransparent: true, hideOutput: true });
    expect(events[0]!.data).not.toHaveProperty('userCommand');
    expect(events[2]!.data).toMatchObject({ visibleInChat: false, isTransparent: true, collapsed: true, success: true });
  });

  it.each([
    ['reports a failure', async () => failed, 'file_not_found', 'ENOENT: no such file'],
    ['throws', async () => { throw new Error('boom'); }, 'system_error', 'boom'],
  ])('leaves a closed call and a valid pair in the history when the tool %s', async (_name, execute, type, message) => {
    const { runner, recorded, events, types } = setup(vi.fn(execute));
    await runner.attach([mention('missing.ts')], signal);
    expect(types()).toEqual(LIFECYCLE);
    expect(events[2]!.data).toMatchObject({ success: false, error: expect.stringContaining(message) });
    const id = recorded[0]!.tool_calls![0]!.id;
    expect(recorded[1]).toMatchObject({ tool_call_id: id, is_error: true });
    expect(recorded[1]!.content).toContain(`[Tool Call ID: ${id}]`);
    expect(recorded[1]!.content).toContain(`<error type="${type}">`);
    expect(recorded[1]!.metadata).toMatchObject({
      tool_status: { [id]: 'error' },
      tool_result: { [id]: { error: expect.stringContaining(message), error_type: type } },
    });
  });
});
