import type { Agent } from '@agent/Agent.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType } from '@shared/index.js';

/** Stop the agent's turn. With the main stream, also stop every agent that works for it and withdraw what any of them asks. */
export function interruptTurn(agent: Agent, stream: ActivityStream | undefined): void {
  const emit = (type: ActivityEventType) => stream?.emit({ id: `${type}_${Date.now()}`, type, timestamp: Date.now(), data: {} });
  emit(ActivityEventType.USER_INTERRUPT_INITIATED);
  agent.getSession().cancel();
  emit(ActivityEventType.INTERRUPT_ALL);
}
