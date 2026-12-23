import type { Agent } from '@agent/Agent.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType } from '@shared/index.js';

/** Whether there is work to interrupt, including a queued message that is about to run. */
export const isTurnRunning = (agent: Agent | undefined): boolean =>
  Boolean(agent?.isProcessing() || agent?.getInputQueue?.().isExecuting());

/** Stop the agent's turn. Everything it was asking the user is withdrawn. */
export function interruptTurn(agent: Agent, stream: ActivityStream | undefined): void {
  const emit = (type: ActivityEventType) => stream?.emit({ id: `${type}_${Date.now()}`, type, timestamp: Date.now(), data: {} });
  emit(ActivityEventType.USER_INTERRUPT_INITIATED);
  agent.getSession().cancel();
  emit(ActivityEventType.INTERRUPT_ALL);
}
