import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { WaitTool } from '../WaitTool.js';
import { MissingBackgroundTasksError } from '../../services/BackgroundTaskRegistry.js';
import { InterruptionAbortReason } from '../../agent/InterruptionManager.js';

describe('WaitTool', () => {
  it('reports a lost dependency without acknowledging partial results', async () => {
    const acknowledgeResults = vi.fn();
    ServiceRegistry.getInstance().registerInstance('background_task_registry', {
      waitFor: vi.fn().mockRejectedValue(new MissingBackgroundTasksError(['lost'])),
      acknowledgeResults,
    } as any);
    const result = await new WaitTool(new ActivityStream()).execute({ task_ids: ['done', 'lost'] });
    expect(result.success).toBe(false);
    expect(result.error).toContain('lost');
    expect(acknowledgeResults).not.toHaveBeenCalled();
  });
  beforeEach(async () => {
    await ServiceRegistry.getInstance().shutdown();
  });

  afterEach(async () => {
    await ServiceRegistry.getInstance().shutdown();
  });

  it('keeps the agent report in model context and preserves unrelated shell output', async () => {
    const task = { status: 'done', startTime: 100, endTime: 200 };
    ServiceRegistry.getInstance().registerInstance('background_task_registry', {
      waitFor: async () => [
        { ...task, id: 'agent-1', label: 'Reviewer', kind: 'agent', result: 'Detailed report' },
        { ...task, id: 'shell-1', label: 'Tests', kind: 'shell', result: 'Tests passed' },
      ],
      acknowledgeResults: vi.fn(),
    } as any);
    const result = await new WaitTool(new ActivityStream()).execute({ all: true });
    expect(result.content).toContain('Detailed report');
    expect(result.display_content).not.toContain('Detailed report');
    expect(result.display_content).toContain('[done] Reviewer');
    expect(result.display_content).toContain('Tests passed');
  });

  it('yields to a turn interjection without cancelling the background task', async () => {
    const task = {
      id: 'agent-1',
      kind: 'agent',
      label: 'test agent',
      status: 'running',
      startTime: Date.now(),
      endTime: null,
      result: null,
      error: null,
      watched: false,
      blocksCompletion: true,
    } as const;
    let observedSignal: AbortSignal | undefined;
    const waitFor = vi.fn(async (_target: unknown, opts: { signal?: AbortSignal }) => {
      observedSignal = opts.signal;
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) resolve();
        else opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return [task];
    });
    const acknowledgeResults = vi.fn();
    ServiceRegistry.getInstance().registerInstance('background_task_registry', {
      get: () => task,
      waitFor,
      acknowledgeResults,
    } as any);

    const controller = new AbortController();
    const tool = new WaitTool(new ActivityStream());
    const waiting = tool.execute(
      { all: true },
      'wait-call',
      undefined,
      false,
      false,
      { turnInterruptionSignal: controller.signal },
    );
    await vi.waitFor(() => expect(observedSignal).toBe(controller.signal));

    controller.abort(new InterruptionAbortReason({ kind: 'user_interjection', sender: 'agent-7' }));

    const result = await waiting;
    expect(result.success).toBe(true);
    expect(result.content).toContain('Wait interrupted: a message from agent-7 arrived');
    expect(result.content).not.toContain('by user');
    expect((result as any).interrupted_by).toBe('user_interjection');
    expect(result.content).toContain('still running');
    expect(task.status).toBe('running');
    expect(acknowledgeResults).toHaveBeenCalledWith([task]);
  });
});
