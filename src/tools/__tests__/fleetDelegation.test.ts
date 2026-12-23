import { describe, expect, it, vi } from 'vitest';
import { runFleetDelegation, type FleetDelegationParams } from '../fleetDelegation.js';
import { BackgroundAgentManager } from '../../services/BackgroundAgentManager.js';
import { ConversationInputQueue } from '../../services/ConversationInputQueue.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';

function fixture(): FleetDelegationParams {
  return { manager: new BackgroundAgentManager(), activityStream: new ActivityStream(),
    agentType: 'test', taskPrompt: 'work', callId: 'call', subAgent: { interrupt: vi.fn() } as any,
    pooledAgent: null, run: vi.fn(async () => 'verified'), cleanup: vi.fn(async () => {}) };
}

describe('delegation settlement ownership', () => {
  it('records the backup model that served a completed task', async () => {
    const params = fixture();
    const stream = new ActivityStream();
    params.subAgent.getActivityStream = () => stream;
    params.subAgent.getModelClient = () => ({ modelName: 'primary' }) as any;
    params.run = async () => {
      stream.emit({ id: 'route', type: ActivityEventType.STATUS_MESSAGE, timestamp: 1,
        data: { message: 'Using backup', route: { connection: 'b', model: 'backup', fallback: true } } });
      return 'verified';
    };
    const task = params.manager.getTask((await runFleetDelegation(params)).taskId)!;
    await task.promise;
    expect(task.completedModel).toBe('backup');
  });

  it('reports live progress and hands off confirmed edits and checks on cancellation', async () => {
    const params = fixture();
    const messages: import('../../types/index.js').Message[] = [];
    params.subAgent.getMessages = () => messages;
    params.run = async () => {
      messages.push({ role: 'assistant', content: '', tool_calls: [
        { id: 'a', type: 'function', function: { name: 'apply-patch', arguments: { file_path: 'mesh.ts' } } },
        { id: 'b', type: 'function', function: { name: 'bash', arguments: { command: 'npm test' } } },
      ] }, { role: 'tool', content: '', metadata: { tool_status: { a: 'success', b: 'error' } } });
      expect(params.manager.getStatusReminders()[0]!.text).toContain('bash error npm test');
      params.manager.cancelTask(params.manager.listTasks()[0]!.id);
      return 'stopping';
    };
    const { taskId } = await runFleetDelegation(params);
    const task = params.manager.getTask(taskId)!;
    await task.promise;
    expect(task.status).toBe('cancelled');
    expect(task.result).toMatch(/Files edited with edit tools:\n- mesh\.ts/);
    expect(task.result).toMatch(/Latest check commands:\n- error npm test/);
  });

  it('says that a message paused by the interrupt that ended the run was not sent', async () => {
    const params = fixture();
    const queue = new ConversationInputQueue(() => false);
    params.subAgent.getInputQueue = () => queue;
    const execute = vi.fn();
    params.run = async () => {
      void queue.enqueue('for later', execute, { pausable: true });
      params.manager.cancelTask(params.manager.listTasks()[0]!.id);
      return 'stopping';
    };
    const task = params.manager.getTask((await runFleetDelegation(params)).taskId)!;
    await task.promise;
    expect(task.status).toBe('cancelled');
    expect(execute).not.toHaveBeenCalled();
    expect(queue.getSnapshot()).toEqual([expect.objectContaining({ text: 'for later', status: 'not_sent' })]);
  });

  it('returns immediately while retaining ownership through slow cleanup', async () => {
    vi.useFakeTimers();
    const params = fixture();
    let finish!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    params.cleanup = vi.fn(() => { entered(); return new Promise<void>(resolve => { finish = resolve; }); });
    const operation = runFleetDelegation(params);
    await ready;
    const task = params.manager.listTasks()[0];
    let stopped = false;
    const shutdown = params.manager.shutdown().then(() => { stopped = true; });
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(stopped).toBe(false);
      expect(task!.status).toBe('running');
      expect(params.manager.getCount()).toBe(1);
      finish();
      await operation;
      await shutdown;
      expect(task!.status).toBe('done');
      expect(params.cleanup).toHaveBeenCalledOnce();
    } finally { finish(); vi.useRealTimers(); }
  });

  it('publishes completion once after asynchronous cleanup', async () => {
    const params = fixture();
    const emit = vi.spyOn(params.activityStream, 'emit');
    let finish!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    params.cleanup = vi.fn(() => { entered(); return new Promise<void>(resolve => { finish = resolve; }); });
    const operation = runFleetDelegation(params);
    await ready;
    const task = params.manager.listTasks()[0];
    expect((await operation).taskId).toBe(task!.id);
    finish();
    await task!.promise;
    expect(params.cleanup).toHaveBeenCalledOnce();
    expect(emit.mock.calls.filter(([event]) => event.type === ActivityEventType.AGENT_BACKGROUND_COMPLETE)).toHaveLength(1);
    await params.manager.shutdown();
  });

  it('retains and reports detached cleanup failure through shutdown', async () => {
    const params = fixture();
    params.cleanup = vi.fn(async () => { throw new Error('release failed'); });
    await runFleetDelegation(params);
    const task = params.manager.listTasks()[0];
    await expect(task!.promise).rejects.toThrow('Delegation cleanup failed');
    expect(task!.status).toBe('error');
    expect(task!.error).toContain('release failed');
    await expect(params.manager.shutdown()).rejects.toThrow('Background agent shutdown failed');
    expect(params.manager.getCount()).toBe(1);
    expect(params.cleanup).toHaveBeenCalledOnce();
  });

  it('owns admission-failure cleanup without starting the model', async () => {
    const params = fixture();
    await params.manager.shutdown();
    await expect(runFleetDelegation(params)).rejects.toThrow('shutting down');
    expect(params.run).not.toHaveBeenCalled();
    expect(params.cleanup).toHaveBeenCalledOnce();
  });

  it('does not evict a consumed finalization failure under retention pressure', async () => {
    const params = fixture();
    params.manager = new BackgroundAgentManager(1);
    params.cleanup = vi.fn(async () => { throw new Error('release failed'); });
    await runFleetDelegation(params);
    const failed = params.manager.listTasks()[0];
    await expect(failed!.promise).rejects.toThrow('Delegation cleanup failed');
    params.manager.acknowledgeCompletedResults([failed!.id]);
    expect(() => params.manager.removeTask(failed!.id)).toThrow('successful finalization');

    params.cleanup = vi.fn(async () => {});
    for (let index = 0; index < 3; index++) {
      const outcome = await runFleetDelegation(params);
      await params.manager.getTask(outcome.taskId)!.promise;
      params.manager.acknowledgeCompletedResults([outcome.taskId]);
    }
    expect(params.manager.getTask(failed!.id)).toBe(failed);
    await expect(params.manager.shutdown()).rejects.toThrow('Background agent shutdown failed');
  });

  it('allows removal of ordinary model errors after successful finalization', async () => {
    const params = fixture();
    params.run = vi.fn(async () => { throw new Error('model failed'); });
    await runFleetDelegation(params);
    const task = params.manager.listTasks()[0];
    await task!.promise;
    expect(task!.status).toBe('error');
    expect(task!.finalizationError).toBeNull();
    params.manager.acknowledgeCompletedResults([task!.id]);
    params.manager.removeTask(task!.id);
    await params.manager.shutdown();
  });
});

it('captures a completed view before release can reset a pooled agent', async () => {
  const params = fixture();
  const view = { messages: [{ role: 'assistant', content: 'original result' }], activeToolCalls: [], isThinking: false, isCompacting: false, contextUsage: 7, statusMessages: [], compactionNotices: [] };
  params.subAgent = { getConversationView: () => ({ getSnapshot: () => view }) } as any;
  params.cleanup = vi.fn(async () => { view.messages[0]!.content = 'reused conversation'; });
  await runFleetDelegation(params);
  const task = params.manager.listTasks()[0]!;
  await task.promise;
  expect(task.acceptingMessages).toBe(false);
  expect(task.completedView?.messages[0]?.content).toBe('original result');
});
