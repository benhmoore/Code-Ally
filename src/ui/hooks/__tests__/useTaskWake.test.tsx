import React from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { BackgroundTaskRegistry } from '@services/BackgroundTaskRegistry.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType } from '@shared/index.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { useTaskWake } from '../useTaskWake.js';

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 30;
  isTTY = true;
  write = (): boolean => true;
}

const mounted: Array<{ unmount: () => void }> = [];

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  const registry = ServiceRegistry.getInstance() as any;
  registry._services.clear();
});

function setup() {
  const task = {
    id: 'agent-review', agentType: 'review', mode: 'background', status: 'done',
    description: 'Review the parser', taskPrompt: 'Review', startTime: 1, endTime: 2, result: 'important findings', error: null, consumed: false, ownerId: undefined as string | undefined,
    isConversationOpen: undefined as (() => boolean) | undefined,
  };
  const manager = {
    listTasks: () => [task],
    findTask: () => task,
    drainCompletedResults: vi.fn(() => {
      if (task.consumed) return [];
      task.consumed = true;
      return [task];
    }),
    acknowledgeCompletedResults: vi.fn(() => { task.consumed = true; }),
  };
  const taskRegistry = new BackgroundTaskRegistry(
    manager as any,
    { listProcesses: () => [] } as any,
    { emit: vi.fn() } as any,
  );
  taskRegistry.markWatched(task.id);
  ServiceRegistry.getInstance().registerInstance('background_task_registry', taskRegistry);
  const activityStream = new ActivityStream();
  const submit = vi.fn();

  const Harness = ({ transcriptViewKey = 0 }: { transcriptViewKey?: number }) => {
    useTaskWake({ isThinking: false, activeAgentId: 'main', transcriptViewKey, submit, allowPeerWake: true });
    return null;
  };
  const app = (transcriptViewKey?: number) =>
    <ActivityProvider activityStream={activityStream}><Harness transcriptViewKey={transcriptViewKey} /></ActivityProvider>;
  const instance = render(
    app(),
    {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  mounted.push(instance);
  const showConversation = (key: number) => instance.rerender(app(key));
  return { activityStream, manager, submit, task, taskRegistry, showConversation };
}

describe('useTaskWake', () => {
  it('coalesces peer notices into one opt-in wake without copying peer text into the prompt', async () => {
    const subscribe = vi.fn((_listener: () => void) => () => {});
    const peers = { autoWake: false, subscribe, peekInbox: () => [{ id: 'one', text: 'private payload' }] };
    ServiceRegistry.getInstance().registerInstance('peer_service', peers as any);
    const { submit } = setup();
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
    expect(submit).not.toHaveBeenCalled();
    peers.autoWake = true;
    const notify = subscribe.mock.calls.at(-1)![0];
    notify();
    notify();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).not.toContain('private payload');
  });

  it('wakes on the shell completion event carrying shellId', async () => {
    const { activityStream, submit, task } = setup();
    activityStream.emit({ id: 'shell-complete', type: ActivityEventType.BACKGROUND_PROCESS_EXIT,
      timestamp: Date.now(), data: { shellId: task.id } });
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(task.consumed).toBe(true);
  });

  it('does not deliver or acknowledge another agent\'s watched completion', async () => {
    const { activityStream, manager, submit, task } = setup();
    task.ownerId = 'nested-owner';
    activityStream.emit({ id: 'complete', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE,
      timestamp: Date.now(), data: { taskId: task.id } });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(submit).not.toHaveBeenCalled();
    expect(manager.acknowledgeCompletedResults).not.toHaveBeenCalled();
    expect(task.consumed).toBe(false);
  });

  it('keeps a result for the conversation that started the work', async () => {
    const { activityStream, submit, task, showConversation } = setup();
    let open = 'other';
    task.isConversationOpen = () => open === 'first';
    activityStream.emit({ id: 'complete', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE,
      timestamp: Date.now(), data: { taskId: task.id } });
    await new Promise(resolve => setTimeout(resolve, 100));
    showConversation(1);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(submit).not.toHaveBeenCalled();
    expect(task.consumed).toBe(false);
    open = 'first';
    showConversation(2);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(expect.stringContaining('important findings'), expect.anything());
  });

  it('coalesces duplicate completion events and acknowledges actual delivery', async () => {
    const { activityStream, manager, submit, task, taskRegistry } = setup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const event = {
      id: 'complete', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE,
      timestamp: Date.now(), data: { taskId: task.id },
    };

    activityStream.emit(event);
    activityStream.emit({ ...event, id: 'duplicate' });
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(expect.stringContaining('important findings'),
      [{ kind: 'arrival', from: 'agent', status: 'done', subject: 'Review the parser' }]);
    expect(manager.acknowledgeCompletedResults).toHaveBeenCalledWith([task.id]);
    expect(taskRegistry.isWatched(task.id)).toBe(false);
  });

  it('drops a queued UI wake after synchronous delivery claims the result', async () => {
    const { activityStream, submit, task, taskRegistry } = setup();
    await new Promise((resolve) => setTimeout(resolve, 0));

    activityStream.emit({
      id: 'complete', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE,
      timestamp: Date.now(), data: { taskId: task.id },
    });
    expect(taskRegistry.drainCompletedAgentResults()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(submit).not.toHaveBeenCalled();
  });
});
