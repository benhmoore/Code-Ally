/**
 * SessionPersistence - Handles automatic session saving
 *
 * Core responsibilities:
 * - Coordinate session auto-save
 * - Gather session data from multiple sources (messages, todos, project context)
 * - Handle session creation when needed
 * - Error handling for save failures
 *
 * This class extracts session persistence logic from Agent to maintain
 * separation of concerns and improve testability.
 */

import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { ConversationManager } from './ConversationManager.js';
import { logger } from '../services/Logger.js';
import type { Message, StartedWork, TaskEnd } from '../types/index.js';
import type { ConversationCheckpoint, ProviderCheckpointState } from './compaction/types.js';

/**
 * Coordinates automatic session saving with multiple data sources
 */
export class SessionPersistence {
  private readonly admissions = new Set<Promise<void>>();

  constructor(
    private conversationManager: ConversationManager,
    private instanceId: string,
    private agentDepth: number = 0
  ) {
    if (agentDepth === 0) conversationManager.enableTranscriptPersistence(() => {
      ServiceRegistry.getInstance().get('session_manager')?.capturePendingContext();
    });
  }

  /**
   * Auto-save session to disk (messages and todos)
   *
   * This is a non-blocking fire-and-forget operation that saves:
   * - Conversation messages
   * - Todo list (if available)
   * - Project context (if available)
   *
   * Creates a new session if none exists and we have user messages.
   *
   * Note: Only the root agent (depth 0) should save sessions.
   * Sub-agents (depth > 0) have their own conversations that should not
   * overwrite the main session.
   */
  async autoSave(): Promise<void> {
    const admission = this.queueSave();
    this.admissions.add(admission);
    try {
      await admission;
    } catch (error) {
      logger.error('[AGENT_SESSION]', this.instanceId, 'Failed to prepare auto-save session:', error);
    } finally {
      this.admissions.delete(admission);
    }
  }

  /** SessionManager can only flush snapshots it has received. First-session
   * creation and patch rebinding may still be preparing those snapshots. */
  async drain(): Promise<void> {
    while (this.admissions.size) await Promise.allSettled(this.admissions);
  }

  /** Note how work ended in the sessions that started it, but for the open one if its conversation already did. */
  recordTaskEnd(work: StartedWork, end: TaskEnd, isNoted: boolean): void {
    if (this.agentDepth > 0) return;
    const sessions = ServiceRegistry.getInstance().get('session_manager');
    sessions?.recordTaskEnd(work, end, isNoted ? sessions.getCurrentSession() : undefined);
  }

  /** Await snapshot admission; critical callers must observe preparation failures. */
  private async queueSave(): Promise<void> {
    // Only root agent should save sessions
    if (this.agentDepth > 0) {
      logger.debug('[AGENT_SESSION]', this.instanceId, `Skipping auto-save for sub-agent (depth ${this.agentDepth})`);
      return;
    }

    const appends = this.conversationManager.captureTranscriptAppends();
    const registry = ServiceRegistry.getInstance();
    const sessionManager = registry.get('session_manager');
    const todoManager = registry.get('todo_manager');

    if (!sessionManager) {
      this.conversationManager.acknowledgeTranscriptAppends(appends);
      return;
    }

    // Get current session
    const currentSession = sessionManager.getCurrentSession();

    // Create a new session if none exists and we have user messages
    if (!currentSession) {
      if (!sessionManager.createsSessions) {
        this.conversationManager.acknowledgeTranscriptAppends(appends);
        return;
      }
      const hasUserMessages = this.conversationManager.getMessages().some(m => m.role === 'user');
      if (hasUserMessages) {
        // Single-flighted in SessionManager: several auto-saves can reach here in
        // the same tick (one per appended message, plus the turn-start commit),
        // and minting a session per caller orphans all but the last one.
        const { sessionName, created } = await sessionManager.ensureCurrentSession();
        if (created) {
          logger.debug('[AGENT_SESSION]', this.instanceId, 'Created new session:', sessionName);

          // Notify PatchManager about the new session
          const patchManager = registry.get('patch_manager');
          await patchManager?.onSessionChange();
        }
      } else {
        return; // No user messages yet, don't create session
      }
    }

    const todos = todoManager?.getTodos();
    const projectContext = registry.get('project_context_detector')?.getCached() ?? undefined;
    const additionalDirectories = registry.get('additional_dirs_manager')?.getAdditionalDirectories();

    if (!this.conversationManager.isTranscriptSnapshotCurrent(appends)) return;
    // Admission is asynchronous even though the eventual disk write is debounced.
    const admitted = await sessionManager.autoSaveFromOwner(
      () => this.conversationManager.getMessages(),
      todos,
      projectContext,
      additionalDirectories,
      appends.messages.length ? appends.messages : this.conversationManager.getTranscript(),
      this.conversationManager.getCheckpoint() ?? undefined,
      this.conversationManager.getProviderState(),
    );
    if (!admitted) throw new Error('Session autosave snapshot was not admitted');
    this.conversationManager.acknowledgeTranscriptAppends(appends);
  }

  /** Persist a turn boundary before any model/tool side effect is attempted. */
  async commitTurnStart(): Promise<void> {
    if (this.agentDepth > 0) return;
    await this.queueSave();
    const sessionManager = ServiceRegistry.getInstance().get('session_manager');
    if (sessionManager && !await sessionManager.forceSave()) {
      throw new Error('Session turn boundary was not persisted');
    }
  }

  /** Durably replace history after a destructive conversation operation. */
  async replaceConversation(
    messages: readonly Message[],
    transcript: readonly Message[],
    providerState: ProviderCheckpointState,
    retainBranchAt?: string,
  ): Promise<boolean> {
    if (this.agentDepth > 0) return true;
    const sessionManager = ServiceRegistry.getInstance().get('session_manager');
    // Explicit no-session operation has nothing durable that could resurrect
    // discarded history, so the in-memory replacement may proceed.
    if (!sessionManager) return true;
    if (
      typeof (sessionManager as any).getCurrentSession === 'function' &&
      !(sessionManager as any).getCurrentSession()
    ) return true;
    if (typeof (sessionManager as any).replaceConversation !== 'function') return false;
    return retainBranchAt
      ? sessionManager.replaceConversation(messages, transcript, providerState, retainBranchAt)
      : sessionManager.replaceConversation(messages, transcript, providerState);
  }

  /** Critical checkpoint commit; returns only after the session manifest is durable. */
  async commitCheckpoint(
    messages: readonly Message[],
    checkpoint: ConversationCheckpoint,
  ): Promise<boolean> {
    if (this.agentDepth > 0) return true;
    // Keep the handoff internally consistent while earlier saves are admitted.
    const snapshot = structuredClone({
      messages,
      transcript: this.conversationManager.getTranscript(),
      checkpoint,
    });
    await this.queueSave();
    const sessionManager = ServiceRegistry.getInstance().get('session_manager');
    if (!sessionManager || typeof (sessionManager as any).commitConversationCheckpoint !== 'function') {
      return false;
    }
    return (sessionManager as any).commitConversationCheckpoint(
      snapshot.messages,
      snapshot.transcript,
      snapshot.checkpoint,
    );
  }
}
