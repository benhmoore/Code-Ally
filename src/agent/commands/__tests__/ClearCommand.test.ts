import { expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import type { ConversationRoute } from '@services/ConversationRoute.js';
import { PlanModeManager } from '@services/PlanModeManager.js';
import { ActivityEventType } from '@shared/index.js';
import { commandSession } from './helpers/commandSession.js';

function setup(clearConversation: () => Promise<void> = async () => {}) {
  const planMode = new PlanModeManager(new ActivityStream());
  planMode.enterPlanMode();
  const session = commandSession({ plan_mode_manager: planMode }, { clearConversation });
  const cleared = vi.fn();
  session.activityStream.subscribe(ActivityEventType.CONVERSATION_CLEAR, cleared);
  return { ...session, planMode, cleared };
}

it('empties the view once the conversation is cleared', async () => {
  const { confirm, cleared } = setup(async () => { expect(cleared).not.toHaveBeenCalled(); });
  expect(await confirm('/clear', 'child')).toEqual({ kind: 'none' });
  expect(cleared).toHaveBeenCalledOnce();
});

it('leaves the view when the conversation could not be cleared', async () => {
  const { confirm, cleared, planMode } = setup(async () => { throw new Error('save failed'); });
  await expect(confirm('/clear')).rejects.toThrow('save failed');
  expect(cleared).not.toHaveBeenCalled();
  expect(planMode.isActive()).toBe(true);
});

it.each<[ConversationRoute['kind'], boolean]>([['primary', false], ['child', true]])(
  'ends plan mode only with the conversation it belongs to (%s)', async (kind, active) => {
    const { confirm, planMode } = setup();
    await confirm('/clear', kind);
    expect(planMode.isActive()).toBe(active);
  });
