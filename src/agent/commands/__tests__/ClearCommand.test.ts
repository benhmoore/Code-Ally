import { describe, expect, it, vi } from 'vitest';
import { ActivityEventType } from '@shared/index.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { PlanModeManager } from '@services/PlanModeManager.js';
import { ClearCommand } from '../ClearCommand.js';

describe('ClearCommand', () => {
  it('clears through the agent before resetting the UI', async () => {
    const order: string[] = [];
    const agent = {
      clearConversation: vi.fn(async () => { order.push('persisted'); }),
    };
    const activityStream = {
      emit: vi.fn(() => { order.push('emitted'); }),
    };
    const registry = {
      get: (name: string) => name === 'agent' ? agent : activityStream,
    };

    const result = await new ClearCommand().execute([], [], registry as never, {
      route: { id: 'child', kind: 'child', agent, activityStream, isAvailable: () => true },
    } as never);

    expect(result.kind).not.toBe('error');
    expect(agent.clearConversation).toHaveBeenCalledOnce();
    expect(activityStream.emit).toHaveBeenCalledWith(expect.objectContaining({
      type: ActivityEventType.CONVERSATION_CLEAR,
    }));
    expect(order).toEqual(['persisted', 'emitted']);
  });

  it('does not clear the UI when durable replacement fails', async () => {
    const activityStream = { emit: vi.fn() };
    const registry = {
      get: (name: string) => name === 'agent'
        ? { clearConversation: vi.fn(async () => { throw new Error('save failed'); }) }
        : activityStream,
    };

    await expect(
      new ClearCommand().execute([], [], registry as never, {
        route: { id: 'child', kind: 'child', agent: registry.get('agent'), activityStream, isAvailable: () => true },
      } as never)
    ).rejects.toThrow('save failed');
    expect(activityStream.emit).not.toHaveBeenCalled();
  });

  it.each([['primary', false], ['child', true]])('ends plan mode only with the conversation it belongs to (%s)', async (kind, active) => {
    const planMode = new PlanModeManager(new ActivityStream());
    planMode.enterPlanMode();
    const registry = { get: () => planMode };
    await new ClearCommand().execute([], [], registry as never, {
      route: { id: 'one', kind, agent: { clearConversation: vi.fn() }, activityStream: { emit: vi.fn() }, isAvailable: () => true },
    } as never);
    expect(planMode.isActive()).toBe(active);
  });
});
