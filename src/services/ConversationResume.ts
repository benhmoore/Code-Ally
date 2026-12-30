import type { Agent } from '../agent/Agent.js';
import type { Message } from '../types/index.js';
import type { ServiceRegistry } from './ServiceRegistry.js';
import type { SessionReplayData, SessionResume } from './SessionRestoreCoordinator.js';
import type { SessionResumeState } from './SessionRuntime.js';
import { indexToolBatches, recoverConversation } from '../utils/conversationRecovery.js';
import { isPersistentMessage } from '../utils/messagePersistence.js';

/**
 * Add results repaired in the active conversation to the full transcript used
 * for UI reconstruction. Session recovery repairs the provider-facing active
 * window, while the immutable transcript can still end at the interrupted call.
 */
export function supplementTranscriptToolResults(
  transcriptMessages: Message[],
  recoveredMessages: Message[]
): Message[] {
  const { pending } = indexToolBatches(transcriptMessages);
  if (!pending.size) return transcriptMessages;

  // The active window and the visible transcript can start at different turns.
  // Match by the owning assistant message where possible. For legacy messages
  // without IDs, the last occurrence is the one that can still be pending.
  const missing = new Map<string, Message>();
  for (const [index, results] of indexToolBatches(recoveredMessages).batches) {
    for (const [id, result] of results) {
      const owner = pending.get(id);
      if (owner === undefined) continue;
      const savedId = transcriptMessages[owner]?.id;
      const activeId = recoveredMessages[index]?.id;
      if (!savedId || !activeId || savedId === activeId) missing.set(id, result);
    }
  }
  return missing.size ? [...transcriptMessages, ...missing.values()] : transcriptMessages;
}

/** Restore the same portable history and interrupted-tool outcomes in every frontend. */
export function prepareConversationResume(state: SessionResumeState) {
  const recovered = recoverConversation(state.messages.filter(isPersistentMessage));
  const transcript = supplementTranscriptToolResults(
    (state.transcript ?? state.messages).filter(isPersistentMessage), recovered.messages);
  const checkpoint = state.checkpoint ? structuredClone(state.checkpoint) : null;
  let providerState = state.providerState ?? checkpoint?.providerState ?? { kind: 'chat' as const };
  if (recovered.changed && providerState.kind !== 'chat') {
    providerState = { kind: 'chat' };
    if (checkpoint) {
      checkpoint.providerState = providerState;
      checkpoint.strategy = checkpoint.portability === 'extractive' ? 'local-extractive' : 'local-structured';
    }
  }
  return {
    state: { messages: recovered.messages, transcript, checkpoint, providerState,
      canonicalMessages: state.canonicalMessages ?? [] },
    interruption: recovered.interruption,
  };
}

/**
 * Continue a saved conversation with everything the session holds. What is left
 * out here is lost, because the next save writes the live state over it.
 * Returns what could not be restored, in words for the user.
 */
export async function resumeConversation(
  data: SessionReplayData,
  agent: Agent,
  registry: ServiceRegistry,
  resume: SessionResume = state => agent.getSession().resume(state),
): Promise<string[]> {
  const { state, interruption } = prepareConversationResume(data);
  // Rejects active or queued work before any shared service changes.
  resume(state);

  registry.get('todo_manager')?.restoreTodos(data.todos ?? []);
  registry.get('project_context_detector')?.setCached(data.projectContext ?? null);
  const problems = await registry.get('additional_dirs_manager')?.replaceDirectories(data.additional_directories ?? []) ?? [];

  if (interruption === 'interrupted_turn') {
    agent.addMessage({
      role: 'user',
      content: 'Continue from where you left off. The previous turn was interrupted.',
      metadata: { ephemeral: true },
    });
  }
  agent.removeEphemeralSystemReminders();
  agent.cleanupStaleReminders();
  return problems.map(problem => `${problem}. This conversation no longer has access to it.`);
}
