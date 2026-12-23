import { useMemo } from 'react';
import type { AgentRun } from '../transcript/AgentHeader.js';
import type { BackgroundAgentInfo } from './useBackgroundAgents.js';

/**
 * The agent at the head of its own conversation. The list of agents is read
 * again every second, and this stays the same object until something changed.
 */
export function useAgentRun(task: BackgroundAgentInfo | undefined): AgentRun | undefined {
  const { id, agentType, description, taskPrompt, model, status, stopping, startTime, endTime = null } = task ?? {};
  return useMemo(() => id === undefined || status === undefined || startTime === undefined ? undefined : {
    // A message to an agent has a row of its own, where it arrived.
    id, ...(agentType !== 'message' && { subject: description?.trim(), instruction: taskPrompt }),
    model, status, stopping, startTime, endTime,
  }, [id, agentType, description, taskPrompt, model, status, stopping, startTime, endTime]);
}
