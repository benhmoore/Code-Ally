/**
 * useAgentRouting - Keep conversation ownership separate from input routing.
 *
 * `primaryAgent` owns the main conversation. `foregroundAgent` is the agent the
 * user is currently viewing and addressing. Fleet navigation replaces only the foreground route.
 */

import { useCallback, useState } from 'react';
import { Agent } from '@agent/Agent.js';
import { logger } from '@services/Logger.js';

interface AgentRoutingState {
  primaryAgent: Agent;
  foregroundAgent: Agent;
  foregroundAgentId: string;
}

export interface AgentRouting extends AgentRoutingState {
  selectForegroundConversation: (agent: Agent, agentId: string) => void;
  returnToPrimaryConversation: () => void;
}

export const useAgentRouting = (
  initialPrimaryAgent: Agent,
): AgentRouting => {
  const [routing, setRouting] = useState<AgentRoutingState>({
    primaryAgent: initialPrimaryAgent,
    foregroundAgent: initialPrimaryAgent,
    foregroundAgentId: 'main',
  });

  const selectForegroundConversation = useCallback((agent: Agent, agentId: string) => {
    logger.debug('[AGENT_ROUTING_HOOK]', 'Foreground agent changed:', agent.getInstanceId());
    setRouting((current) => ({ ...current, foregroundAgent: agent, foregroundAgentId: agentId }));
  }, []);

  const returnToPrimaryConversation = useCallback(() => {
    setRouting((current) => ({
      ...current,
      foregroundAgent: current.primaryAgent,
      foregroundAgentId: 'main',
    }));
  }, []);

  return {
    ...routing,
    selectForegroundConversation,
    returnToPrimaryConversation,
  };
};
