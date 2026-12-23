/**
 * useSessionResume - Handle session resumption on mount
 *
 * This hook handles loading a session from disk when the app starts,
 * including restoring messages, todos, tool calls, and project context.
 */

import { useEffect, useRef, useState } from 'react';
import { Agent } from '@agent/Agent.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { AppActions } from '../contexts/AppContext.js';
import { setTerminalTitle } from '../../utils/terminal.js';
import {
  SessionRestoreCoordinator,
  type SessionResume,
  type SessionReplayData,
  type SessionRestoreOutcome,
} from '@services/SessionRestoreCoordinator.js';
import { logger } from '@services/Logger.js';
import { resumeConversation } from '@services/ConversationResume.js';

/**
 * Result of session resume operation
 */
export interface SessionResumeResult {
  /** Whether session has been loaded */
  sessionLoaded: boolean;
}

/**
 * Core session loading logic shared between direct resume and interactive selection
 */
async function loadSessionData(
  sessionData: SessionReplayData,
  agent: Agent,
  actions: AppActions,
  resume?: SessionResume
): Promise<void> {
  const serviceRegistry = ServiceRegistry.getInstance();

  const problems = await resumeConversation(sessionData, agent, serviceRegistry, resume);

  // Totals belong to the session, so a resumed session shows what it already cost.
  serviceRegistry.get('session_manager')?.restoreUsage(sessionData.usage);

  // A plan belongs to the conversation it was made in.
  serviceRegistry.get('plan_mode_manager')?.reset();

  // Initialize idle task coordinator from session metadata
  const coordinator = serviceRegistry.get('idle_task_coordinator');
  coordinator?.initializeFromSession(sessionData);

  // Resume already replaced the owner projection, including reconstructed tools.
  actions.resetTranscriptView();
  for (const problem of problems) {
    actions.addMessage({ role: 'assistant', content: problem, metadata: { isError: true } });
  }

  // Update context usage
  // loadConversationState already refreshed the agent-owned TokenManager. Read
  // that result directly instead of requesting a redundant full-history pass.
  actions.setContextUsage(agent.getContextUsagePercentage());

  // Update terminal title with session title
  if (sessionData.metadata?.title) {
    setTerminalTitle(sessionData.metadata.title);
  }
}

/** Capture the live owner and service state for an admitted restore rollback. */
function captureSessionRollback(agent: Agent, actions: AppActions): (resume?: SessionResume) => Promise<void> {
  const registry = ServiceRegistry.getInstance();
  const conversation = agent.getConversationManager();
  const messages = conversation.getMessages();
  const state = structuredClone({
    messages: [...messages],
    transcript: [...conversation.getTranscript()],
    checkpoint: conversation.getCheckpoint(),
    providerState: conversation.getProviderState(),
    canonicalMessages:
      conversation.getCanonicalActiveMessages(messages.map(message => message.id).filter((id): id is string => !!id)) ??
      [],
  });
  const todos = structuredClone(registry.get('todo_manager')?.getTodos());
  const project = structuredClone(registry.get('project_context_detector')?.getCached());
  const directories = registry.get('additional_dirs_manager')?.getAdditionalDirectories();
  return async resume => {
    (resume ?? (saved => agent.getSession().resume(saved)))(state);
    if (todos) registry.get('todo_manager')?.restoreTodos(todos);
    if (project !== undefined) registry.get('project_context_detector')?.setCached(project);
    // One that is gone by now cannot be had back, and is no reason to give the conversation up.
    if (directories) await registry.get('additional_dirs_manager')?.replaceDirectories(directories);
    actions.resetTranscriptView();
    actions.setContextUsage(agent.getContextUsagePercentage());
  };
}

/** Share one admitted restore transaction between startup and `/resume`. */
function restoreSessionForAgent(
  coordinator: SessionRestoreCoordinator,
  sessionId: string,
  agent: Agent,
  actions: AppActions,
  ownsRequest: () => boolean
): Promise<SessionRestoreOutcome> {
  return coordinator.restoreSession(sessionId, (data, resume) => loadSessionData(data, agent, actions, resume), {
    ownsRequest,
    runExclusive: operation => agent.getSession().withIdleMutation(operation),
    captureRollback: () => captureSessionRollback(agent, actions),
    onRollbackFailure: () => {
      // Closing rejects queued/new work synchronously; teardown waits for the lease.
      void agent
        .getSession()
        .close()
        .catch(error => logger.error('[SessionRestore] Failed to close inconsistent owner:', error));
    },
  });
}

/** Continue a saved session at the user's request. Rejects with the reason when that fails. */
export async function resumeSavedSession(sessionId: string, agent: Agent, actions: AppActions): Promise<void> {
  const outcome = await restoreSessionForAgent(restoreCoordinator(), sessionId, agent, actions, () => true);
  if (outcome.status === 'error') throw new Error(outcome.message);
  if (outcome.status === 'unavailable') throw new Error('Session storage is unavailable');
}

function restoreCoordinator(): SessionRestoreCoordinator {
  const registry = ServiceRegistry.getInstance();
  return new SessionRestoreCoordinator({
    getSessionManager: () => registry.get('session_manager'),
    getPatchManager: () => registry.get('patch_manager'),
  });
}

interface StartupJob {
  agent: Agent;
  target: string;
  active: boolean;
  promise: Promise<SessionRestoreOutcome>;
}

/** Resume startup once per owner/target; stale completion cannot publish into a new route. */
export function useSessionResume(
  sessionId: string | null | undefined,
  agent: Agent,
  actions: AppActions,
): SessionResumeResult {
  const [readiness, setReadiness] = useState({ agent, target: sessionId, loaded: !sessionId });
  const latest = useRef({ agent, target: sessionId, actions });
  latest.current = { agent, target: sessionId, actions };
  const pending = useRef<StartupJob | undefined>(undefined);

  useEffect(() => {
    if (!sessionId) {
      setReadiness({ agent, target: sessionId, loaded: true });
      return;
    }
    let job = pending.current;
    if (!job || job.agent !== agent || job.target !== sessionId) {
      job = { agent, target: sessionId, active: true, promise: Promise.resolve({ status: 'unavailable' }) };
      const owner = job;
      const ownsRequest = () =>
        owner.active && latest.current.agent === owner.agent && latest.current.target === owner.target;
      owner.promise = restoreSessionForAgent(restoreCoordinator(), sessionId, agent, latest.current.actions, ownsRequest);
      pending.current = owner;
    }
    job.active = true;
    const owner = job;
    let cancelled = false;
    const current = () =>
      !cancelled && owner.active && latest.current.agent === owner.agent && latest.current.target === owner.target;
    const settle = (problem?: string) => {
      if (!current()) return;
      if (problem) latest.current.actions.addMessage({ role: 'assistant', content: problem, metadata: { isError: true } });
      setReadiness({ agent: owner.agent, target: owner.target, loaded: true });
    };
    void owner.promise.then(
      outcome => settle(outcome.status === 'error' ? outcome.message
        : outcome.status === 'unavailable' ? 'Session storage is unavailable' : undefined),
      error => {
        logger.error('[SessionRestore] Startup failed:', error);
        settle(`Failed to restore session: ${error instanceof Error ? error.message : String(error)}`);
      });
    return () => {
      cancelled = true;
      owner.active = false;
    };
  }, [agent, sessionId]);

  return {
    sessionLoaded: readiness.agent === agent && readiness.target === sessionId ? readiness.loaded : !sessionId,
  };
}
