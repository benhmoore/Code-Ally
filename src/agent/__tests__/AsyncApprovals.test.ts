import { MCPTool } from '../../mcp/MCPTool.js';
import type { MCPServerManager } from '../../mcp/MCPServerManager.js';
import { BashTool } from '../../tools/BashTool.js';
import { ToolCapability } from '../../tools/ToolCapability.js';
import { PermissionPolicyService } from '../../services/PermissionPolicyService.js';
import { afterEach, expect, it, vi } from 'vitest';
import { Agent } from '../Agent.js';
import { TrustManager, PermissionChoice } from '../TrustManager.js';
import { PermissionManager } from '../../security/PermissionManager.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { WriteTool } from '../../tools/WriteTool.js';
import { ReadTool } from '../../tools/ReadTool.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { ActivityEventType as E, type Message, type ToolCall } from '../../types/index.js';
import { reconstructToolCallsFromMessages } from '../../services/conversationTools.js';
import { permissionAuthority } from '../../security/permissionTask.js';

const write = (id: string, file = id): ToolCall => ({
  id,
  type: 'function',
  function: { name: 'write', arguments: { file_path: file + '-approval-fixture.txt', content: 'test' } },
});
const read: ToolCall = {
  id: 'inspect',
  type: 'function',
  function: { name: 'read', arguments: { file_path: 'README.md' } },
};
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of close.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

const remoteNames = ['begin-task', 'get-scene-outline', 'search-catalog'];
const remoteCalls = remoteNames.map((id): ToolCall => ({
  id,
  type: 'function',
  function: { name: 'mcp-roughform-' + id, arguments: {} },
}));

type Batch = ToolCall[] | ((requests: string[], approve: (index: number) => void) => ToolCall[]);
function fixture(batches: Batch[], mode: 'auto' | 'manual' = 'manual') {
  const stream = new ActivityStream();
  const prompts: string[] = [];
  const dismissed: string[] = [];
  const ended: string[] = [];
  stream.subscribe(E.PERMISSION_REQUEST, e => prompts.push(e.data.requestId));
  stream.subscribe(E.PERMISSION_DISMISSED, e => dismissed.push(e.data.requestId));
  stream.subscribe(E.TOOL_CALL_END, e => ended.push(e.id));
  const trust = new TrustManager(mode, stream);
  const config = { ...DEFAULT_CONFIG, permission_mode: mode, model: 'fixture' };
  if (mode === 'auto') {
    const policy = new PermissionPolicyService();
    policy.configure(config);
    trust.setPermissionPolicy(policy);
    close.push(() => policy.cleanup());
  }
  const remote = remoteNames.map(
    name =>
      new MCPTool(
        'roughform',
        { name, description: name, inputSchema: {} },
        [ToolCapability.RemoteEffect],
        {} as MCPServerManager,
        stream
      )
  );
  const tools = new ToolManager([new WriteTool(stream), new ReadTool(stream), new BashTool(stream), ...remote]);
  const executed: string[] = [];
  vi.spyOn(tools, 'executeTool').mockImplementation(async (_name, _args, id) => {
    executed.push(id!);
    return { success: true, content: 'evidence-' + id, error: '' };
  });
  const schemas: string[][] = [];
  const requests: Message[][] = [];
  const model = {
    modelName: 'fixture',
    send: vi.fn(async (messages: Message[], options: import('../../llm/ModelClient.js').SendOptions) => {
      schemas.push(options.functions?.map(definition => definition.function.name) ?? []);
      requests.push(structuredClone(messages));
      const next = batches.shift();
      const calls = typeof next === 'function' ? next(prompts, answer) : next;
      return calls
        ? { role: 'assistant', content: '', tool_calls: calls }
        : { role: 'assistant', content: 'finished-' + requests.length };
    }),
  };
  const agent = new Agent(model as any, tools, stream, { config }, undefined, new PermissionManager(trust));
  const answer = (index: number, choice = PermissionChoice.ALLOW) =>
    stream.emit({
      id: 'answer-' + index,
      type: E.PERMISSION_RESPONSE,
      timestamp: Date.now(),
      data: { requestId: prompts[index], choice },
    });
  const turn = agent.sendMessage('Work on separate files.');
  close.push(async () => {
    agent.interrupt();
    await turn;
    trust.cleanup();
    await agent.cleanup();
  });
  return { requests, schemas, agent, answer, turn, prompts, dismissed, executed, ended, stream };
}

it('discards a streamed waiting draft before the approved tool resumes', async () => {
  const f = fixture([[write('a')], () => {
    f.stream.emit({
      id: 'waiting-draft', type: E.ASSISTANT_CHUNK, timestamp: Date.now(),
      data: { chunk: 'This command needs your approval.' },
    });
    expect(f.agent.getConversationView().getSnapshot().streamingContent).toContain('needs your approval');
    return [];
  }]);
  await vi.waitFor(() => {
    expect(f.requests).toHaveLength(2);
    expect(f.agent.getConversationView().getSnapshot().streamingContent).toBeUndefined();
  });
  f.answer(0);
  expect(await f.turn).toBe('finished-3');
  expect(f.executed).toEqual(['a']);
});

it('continues with reads, sleeps on idle, and resumes the frozen request exactly once', async () => {
  const f = fixture([[write('a')], [read]]);
  await vi.waitFor(() => expect(f.requests).toHaveLength(3));
  expect(f.executed).toEqual(['inspect']);
  expect(f.prompts).toHaveLength(1);
  expect(f.agent.isProcessing()).toBe(true);
  expect(f.requests[1]?.some(m => m.content.includes('Awaiting user approval'))).toBe(true);
  const operation = () => f.agent.getConversationView().getSnapshot().activeToolCalls.find(call => call.id === 'a');
  expect(operation()).toMatchObject({ status: 'awaiting_user', error: undefined, endTime: undefined });
  const statuses = new Set<string | undefined>();
  f.agent.getConversationView().subscribe(() => statuses.add(operation()?.status));
  f.answer(0);
  f.answer(0);

  expect(await f.turn).toBe('finished-4');
  expect(f.executed).toEqual(['inspect', 'a']);
  // Approved, but not running yet, is neither waiting for the user nor for the tool.
  expect([...statuses].slice(-3)).toEqual(['scheduled', 'executing', 'success']);
  expect(f.ended.filter(id => id === 'a')).toHaveLength(1);
  const history = f.requests.at(-1)!;
  expect(history.filter(m => m.tool_call_id === 'a')).toHaveLength(1);
  expect(history.some(m => m.role === 'tool' && m.tool_call_id === 'a' && m.content.includes('evidence-a'))).toBe(true);
  expect(permissionAuthority(history)?.humanTask).toBe('Work on separate files.');
  expect(reconstructToolCallsFromMessages(history, { get: () => null }).find(t => t.id === 'a')?.status).toBe(
    'success'
  );
});

it('accepts out-of-order answers on independent targets and refuses a denied retry', async () => {
  const f = fixture([[write('a'), write('b')], [], [], [write('retry', 'a')]]);
  await vi.waitFor(() => expect(f.requests).toHaveLength(2));
  expect(f.prompts).toHaveLength(2);
  f.answer(1);
  await vi.waitFor(() => expect(f.executed).toEqual(['b']));
  await vi.waitFor(() => expect(f.requests).toHaveLength(3));
  f.answer(0, PermissionChoice.DENY);
  await f.turn;
  expect(f.executed).toEqual(['b']);
  expect(f.prompts).toHaveLength(2);
  expect(f.requests.at(-1)?.some(m => m.content.includes('permission_denied'))).toBe(true);
  const calls = f.agent.getConversationView().getSnapshot().activeToolCalls;
  expect(calls.find(call => call.id === 'a')?.status).toBe('denied');
  expect(calls.find(call => call.id === 'b')?.status).toBe('success');
});

it('blocks same-target mutations and repeated calls until a real decision arrives', async () => {
  const f = fixture([
    [write('a')],
    [
      write('duplicate', 'a'),
      {
        ...write('changed', 'a'),
        function: { name: 'write', arguments: { file_path: 'a-approval-fixture.txt', content: 'different' } },
      },
    ],
  ]);
  await vi.waitFor(() => expect(f.requests).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(f.requests).toHaveLength(2);
  expect(f.prompts).toHaveLength(1);
  expect(f.executed).toEqual([]);
  f.answer(0);
  await f.turn;
  expect(f.executed).toEqual(['a']);
  expect(f.requests.at(-1)?.some(m => m.content.includes('Reassess unfinished work'))).toBe(true);
});

it('queues each Roughform call in Auto and preserves execution order across out-of-order approvals', async () => {
  const f = fixture([remoteCalls, [read]], 'auto');
  await vi.waitFor(() => expect(f.requests).toHaveLength(3));
  expect(new Set(f.prompts).size).toBe(3);
  expect(f.executed).toEqual(['inspect']);
  f.answer(2);
  f.answer(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(f.executed).toEqual(['inspect']);
  f.answer(0);
  await f.turn;
  expect(f.executed).toEqual(['inspect', ...remoteNames]);
});

it('allows a verified shell read while a separate request is pending', async () => {
  const f = fixture([[remoteCalls[0]!], [{
    id: 'list', type: 'function', function: { name: 'bash', arguments: { command: 'ls' } },
  }]], 'auto');
  await vi.waitFor(() => expect(f.executed).toEqual(['list']));
  expect(f.prompts).toHaveLength(1);
  f.answer(0);
  await f.turn;
});

it('queues distinct shell prompts and releases an approved call after an earlier denial', async () => {
  const calls = ['npm test', 'npm run lint'].map((command): ToolCall => ({
    id: command,
    type: 'function',
    function: { name: 'bash', arguments: { command } },
  }));
  const f = fixture([calls]);
  await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
  f.answer(1);
  f.answer(0, PermissionChoice.DENY);
  await f.turn;
  expect(f.executed).toEqual(['npm run lint']);
});

it('cancels an approved remote call still waiting for its predecessor', async () => {
  const f = fixture([remoteCalls], 'auto');
  await vi.waitFor(() => expect(f.prompts).toHaveLength(3));
  f.answer(2);
  await new Promise(resolve => setImmediate(resolve));
  f.agent.interrupt();
  await f.turn;
  expect(f.executed).toEqual([]);
});

it('withdraws unanswered prompts on interruption and ignores late answers', async () => {
  const f = fixture([[write('a')]]);
  await vi.waitFor(() => expect(f.requests).toHaveLength(2));
  f.agent.interrupt();
  await f.turn;
  f.answer(0);
  expect(f.executed).toEqual([]);
  expect(f.dismissed).toEqual(f.prompts);
  expect(f.agent.getToolOrchestrator().hasPendingApprovals).toBe(false);
});

it('wakes once after two unanswered minutes and still honors the original approval', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const f = fixture([[write('a')], [], [read]]);
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(120000);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    expect(
      f.requests[2]?.some(
        m =>
          m.content.includes('has not responded') &&
          m.content.includes('still necessary') &&
          m.content.includes('cancel-approval')
      )
    ).toBe(true);
    expect(f.executed).toEqual(['inspect']);
    await vi.advanceTimersByTimeAsync(240000);
    expect(f.requests).toHaveLength(4);
    expect(f.prompts).toHaveLength(1);
    f.answer(0);
    await f.turn;
    expect(f.executed).toEqual(['inspect', 'a']);
  } finally {
    vi.useRealTimers();
  }
});

function withdraw(request_id: string, id = 'withdraw', reason = 'Found a simpler approach.'): ToolCall {
  return { id, type: 'function', function: { name: 'cancel-approval', arguments: { request_id, reason } } };
}

it('withdraws a single prompt, preserves the other and rejects late approval without a second prompt', async () => {
  const f = fixture([[write('a'), write('b')], ids => [withdraw(ids[0]!)]]);
  await vi.waitFor(() => expect(f.requests).toHaveLength(3));
  expect(f.prompts).toHaveLength(2);
  expect(f.dismissed).toEqual([f.prompts[0]]);
  expect(f.schemas[0]).not.toContain('cancel-approval');
  expect(f.schemas[1]).toContain('cancel-approval');
  expect(f.requests[1]?.some(m => m.content.includes(f.prompts[0]!))).toBe(true);
  f.answer(0);
  f.answer(1);
  await f.turn;
  expect(f.executed).toEqual(['b']);
  expect(f.schemas.at(-1)).not.toContain('cancel-approval');
  expect(f.ended.filter(id => id === 'a')).toHaveLength(1);
  const history = f.agent.getMessages();
  expect(history.filter(m => m.tool_call_id === 'a')).toHaveLength(1);
  expect(history.some(m => m.metadata?.backgroundTaskResult && m.content.includes('Found a simpler approach.'))).toBe(
    true
  );
  const tools = reconstructToolCallsFromMessages([...history], { get: () => null });
  expect(tools.find(t => t.id === 'a')?.status).toBe('cancelled');
  expect(tools.find(t => t.id === 'withdraw')?.status).toBe('success');
});

it('reassesses a previously approved remote operation after its predecessor is withdrawn', async () => {
  const f = fixture(
    [
      remoteCalls.slice(0, 2),
      (ids, approve) => {
        approve(1);
        return [withdraw(ids[0]!)];
      },
    ],
    'auto'
  );
  await f.turn;
  expect(f.executed).toEqual([]);
  expect(f.prompts).toHaveLength(2);
  expect(f.dismissed).toEqual([f.prompts[0]]);
  expect(f.requests.at(-1)?.some(m => m.content.includes('Reassess') && m.content.includes('get-scene-outline'))).toBe(
    true
  );
});

it('rejects invalid, repeated and other agents’ request IDs without disturbing their queues', async () => {
  const owner = fixture([[write('a')]]);
  await vi.waitFor(() => expect(owner.prompts).toHaveLength(1));
  const f = fixture([
    [write('b')],
    ids => [
      withdraw(owner.prompts[0]!, 'foreign'),
      withdraw(ids[0]!, 'empty', ' '),
      withdraw(ids[0]!),
      withdraw(ids[0]!, 'repeat'),
    ],
  ]);
  await f.turn;
  const history = f.requests.at(-1)!;
  for (const id of ['foreign', 'empty', 'repeat'])
    expect(history.find(m => m.tool_call_id === id)?.is_error).toBe(true);
  expect(f.dismissed).toEqual(f.prompts);
  expect(owner.dismissed).toEqual([]);
  owner.answer(0);
  await owner.turn;
  expect(owner.executed).toEqual(['a']);
  expect(f.executed).toEqual([]);
});

it('can withdraw an obsolete shell prompt on the two-minute reminder and finish without polling', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const shell: ToolCall = {
      id: 'test',
      type: 'function',
      function: { name: 'bash', arguments: { command: 'npm test' } },
    };
    const f = fixture([[shell], [], ids => [withdraw(ids[0]!)]]);
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(120000);
    expect(await f.turn).toBe('finished-4');
    expect(f.executed).toEqual([]);
    expect(f.dismissed).toEqual(f.prompts);
    expect(f.agent.getToolOrchestrator().hasPendingApprovals).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('withdraws even when an approval arrives while the model is deciding', async () => {
  const f = fixture([
    [write('a')],
    (ids, approve) => {
      approve(0);
      return [withdraw(ids[0]!)];
    },
  ]);
  await f.turn;
  expect(f.executed).toEqual([]);
  expect(f.requests.at(-1)?.some(m => m.metadata?.tool_status?.a === 'cancelled')).toBe(true);
});
