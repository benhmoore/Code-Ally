import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Agent } from '@agent/Agent.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { AppActions } from '../contexts/AppContext.js';
import { useKeys } from '../keys/KeyRouter.js';
import { useBackgroundAgents } from './useBackgroundAgents.js';
import type { Notify } from '../shell/notices.js';
import { plural } from '../theme/format.js';
import { frozenConversation } from './useConversationSelector.js';

const NOTHING_TO_BACKGROUND = 'No command is running';

interface FleetNavigationOptions {
  activeAgentId: string;
  primaryAgent: Agent;
  foregroundAgent: Agent;
  foregroundAgentId: string;
  selectForegroundConversation: (agent: Agent, id: string) => void;
  returnToPrimaryConversation: () => void;
  actions: Pick<AppActions, 'setActiveAgentId' | 'repaintConversationSurface'>;
  notify: Notify;
}

/** Own fleet focus, navigation and the selected conversation's isolated source. */
export function useFleetNavigation(options: FleetNavigationOptions) {
  const {
    activeAgentId,
    primaryAgent,
    foregroundAgent,
    foregroundAgentId,
    selectForegroundConversation,
    returnToPrimaryConversation,
    actions,
    notify,
  } = options;
  const backgroundAgents = useBackgroundAgents();
  const selectedTask = backgroundAgents.find(task => task.id === activeAgentId);
  const isChildSelected = activeAgentId !== 'main';
  const completedChild = !!selectedTask && selectedTask.status !== 'running';
  const [fleetFocused, setFleetFocused] = useState(false);
  // By id, because the list changes while it is open. Main, the first row, stands in for one that is gone.
  const [fleetSelected, setFleetSelected] = useState('main');
  const fleetSelectedIndex = 1 + backgroundAgents.findIndex(task => task.id === fleetSelected);
  const conversationSource = useMemo(() => {
    if (!isChildSelected) return primaryAgent.getSession();
    if (completedChild) return frozenConversation(selectedTask?.completedView);
    return foregroundAgentId === activeAgentId ? foregroundAgent.getSession() : frozenConversation();
  }, [
    isChildSelected,
    primaryAgent,
    completedChild,
    selectedTask?.completedView,
    foregroundAgentId,
    activeAgentId,
    foregroundAgent,
  ]);
  // Frozen completed views are observable but have no live mutation owner.
  const conversationControls = !isChildSelected
    ? primaryAgent.getSession()
    : !completedChild && selectedTask?.status === 'running' && foregroundAgentId === activeAgentId
      ? foregroundAgent.getSession()
      : undefined;
  const previousView = useRef(activeAgentId);
  useEffect(() => {
    if (previousView.current === activeAgentId) return;
    previousView.current = activeAgentId;
    actions.repaintConversationSurface();
  }, [activeAgentId, actions]);
  const returnToMain = useCallback(() => {
    returnToPrimaryConversation();
    actions.setActiveAgentId('main');
  }, [returnToPrimaryConversation, actions]);
  /** Open the list on the agent in view, or else on the one most likely wanted. */
  const handleEnterFleet = useCallback(() => {
    if (!backgroundAgents.length) return;
    const { id } = backgroundAgents.find(task => task.id === activeAgentId)
      ?? backgroundAgents.find(task => task.status === 'running') ?? backgroundAgents[0]!;
    setFleetSelected(id);
    setFleetFocused(true);
  }, [backgroundAgents, activeAgentId]);
  const handleExitFleet = useCallback(() => {
    setFleetFocused(false);
  }, []);
  const handleEnterAgent = useCallback(
    (index: number) => {
      // What comes next is for the conversation that was chosen.
      setFleetFocused(false);
      if (index === 0) {
        if (isChildSelected) returnToMain();
        return;
      }
      const target = backgroundAgents[index - 1];
      if (!target) return;
      selectForegroundConversation(target.subAgent, target.id);
      actions.setActiveAgentId(target.id);
    },
    [backgroundAgents, isChildSelected, returnToMain, selectForegroundConversation, actions]
  );
  const handleBackgroundCommand = useCallback(() => {
    if (completedChild || (isChildSelected && foregroundAgentId !== activeAgentId)) {
      notify(NOTHING_TO_BACKGROUND);
      return;
    }
    const owner = isChildSelected ? foregroundAgent : primaryAgent;
    const count = ServiceRegistry.getInstance().get('bash_process_manager')?.backgroundForeground(owner.getInstanceId()) ?? 0;
    notify(count > 0 ? `Moved ${plural(count, 'command')} to the background` : NOTHING_TO_BACKGROUND);
  }, [notify, completedChild, isChildSelected, foregroundAgentId, activeAgentId, foregroundAgent, primaryAgent]);
  const handleKillAgent = useCallback(
    (index: number) => {
      const target = index > 0 ? backgroundAgents[index - 1] : undefined;
      if (!target) return;
      ServiceRegistry.getInstance().get('background_agent_manager')?.cancelTask(target.id);
      if (activeAgentId === target.id) returnToMain();
    },
    [backgroundAgents, activeAgentId, returnToMain]
  );
  const selectRow = (index: number) => setFleetSelected(backgroundAgents[Math.min(index, backgroundAgents.length) - 1]?.id ?? 'main');
  // The prompt stays on screen, and gets every key the list has no use for.
  useKeys('fleet', action => {
    switch (action) {
      case 'up':
        if (fleetSelectedIndex === 0) handleExitFleet();
        else selectRow(fleetSelectedIndex - 1);
        return true;
      case 'down': selectRow(fleetSelectedIndex + 1); return true;
      case 'open': handleEnterAgent(fleetSelectedIndex); return true;
      case 'stop': handleKillAgent(fleetSelectedIndex); return true;
      case 'leave': handleExitFleet(); return true;
      default: return false;
    }
  }, fleetFocused);
  useEffect(() => {
    if (!backgroundAgents.length) setFleetFocused(false);
    if (isChildSelected && !selectedTask) returnToMain();
  }, [backgroundAgents.length, isChildSelected, selectedTask, returnToMain]);
  return {
    backgroundAgents,
    selectedTask,
    isChildSelected,
    completedChild,
    conversationSource,
    conversationControls,
    fleetFocused,
    fleetSelectedIndex,
    returnToMain,
    handleEnterFleet,
    handleExitFleet,
    handleEnterAgent,
    handleBackgroundCommand,
  };
}
