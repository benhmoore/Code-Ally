/**
 * What undo and rewind do. The surfaces ask and show; every file and history
 * change is made here.
 *
 * Collaborators are suppliers, because some of them can be replaced while the
 * application runs.
 */

import { existsSync } from 'node:fs';
import type { Message } from '../types/index.js';
import type {
  PatchMetadata,
  UndoFileEntry,
  UndoPreview,
  UndoResult,
} from './PatchManager.js';
import { isSubmittedPrompt, withSubmittedContent } from './conversationBounds.js';
import { logger } from './Logger.js';

/** Subset of PatchManager the undo/rewind flows depend on */
export interface UndoPatchManager {
  previewSinglePatch(patchNumber: number): Promise<UndoPreview | null>;
  undoSinglePatch(patchNumber: number): Promise<UndoResult>;
  getRecentFileList(limit?: number): Promise<UndoFileEntry[]>;
  getPatchesSinceTimestamp(timestamp: number): Promise<PatchMetadata[]>;
  previewUndoSinceTimestamp(timestamp: number): Promise<UndoPreview[] | null>;
  undoOperationsSinceTimestamp(timestamp: number): Promise<UndoResult>;
}

/** Subset of Agent the rewind flow depends on */
export interface RewindableAgent {
  getMessages(): readonly Message[];
  rewindToMessage(userMessageIndex: number): Promise<string>;
  noteUndoneFiles(filePaths: readonly string[]): void;
}

/**
 * Subset of TodoManager used when clearing state after a rewind.
 * Declared with method syntax so concrete managers with narrower element types
 * (e.g. `TodoItem[]`) remain assignable.
 */
export interface TodoResettable {
  setTodos?(todos: unknown[]): void;
}

/** Subset of TokenManager used when recomputing context usage after a rewind */
export interface TokenRecomputable {
  updateTokenCount?(messages: readonly Message[]): void;
  getContextUsagePercentage?(): number;
}

export interface UndoCoordinatorDeps {
  getPatchManager: () => UndoPatchManager | null | undefined;
  getAgent: () => RewindableAgent;
  getTodoManager?: () => TodoResettable | null | undefined;
  getTokenManager?: () => TokenRecomputable | null | undefined;
}

/** A message to rewind to, as it was submitted. */
export interface RewindTarget {
  /** Finds the message again when the history has moved in the meantime. */
  id: string;
  message: Message;
}

/** Everything the UI needs to repaint itself after a successful rewind */
export interface RewindOutcome {
  /** Its place among the submitted messages. */
  targetIndex: number;
  targetTimestamp?: number;
  targetMessageContent: string;
  undoneFiles: UndoneFile[];
  failedRestorations: string[];
}

/** What becomes of a file when its changes are undone. */
export type UndoOutcome = 'restored' | 'recreated' | 'deleted';
export interface UndoneFile {
  path: string;
  outcome: UndoOutcome;
}

/** What undoing does to one file, however many changes it takes. */
export interface NetFileChange extends UndoneFile {
  before: string;
  after: string;
}

/** What going back to an earlier time does to the files that changed since. */
export interface RewindPreview {
  files: NetFileChange[];
  /** Files that something else changed too, so that none of their changes can be undone. */
  stuck: string[];
}

/** Tool call statuses that block a rewind */
const BLOCKING_TOOL_STATUSES = new Set(['executing', 'pending', 'validating']);

const STALE_REWIND_TARGET_MESSAGE =
  'The message selected for rewind is no longer in the conversation history ' +
  '(it may have been compacted or cleared). Rewind canceled.';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

function contentKey(content: Message['content']): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/**
 * A stable identity per user message. They do not reliably carry an `id`, so it
 * falls back to time and content, and to the occurrence so that two identical
 * prompts ("continue" twice) stay apart.
 */
function identifyTargets(userMessages: ReadonlyArray<Message>): string[] {
  const seen = new Map<string, number>();
  return userMessages.map((message) => {
    const base =
      message.id ?? `${message.timestamp ?? 'no-timestamp'}::${contentKey(message.content)}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `${base}#${occurrence}`;
  });
}

/** Previews come newest first, each one starting from the result of the one before it. */
export function netFileChanges(previews: readonly UndoPreview[]): NetFileChange[] {
  const files = new Map<string, UndoPreview>();
  for (const preview of previews) {
    const { current_content, exists } = files.get(preview.file_path) ?? preview;
    files.set(preview.file_path, { ...preview, current_content, exists });
  }
  // A file that was made and deleted again was never missed.
  return [...files.values()].filter(({ exists, remains }) => exists || remains).map(file => ({
    path: file.file_path,
    outcome: !file.remains ? 'deleted' : !file.exists ? 'recreated' : 'restored',
    before: file.current_content,
    after: file.predicted_content,
  }));
}

export class UndoCoordinator {
  constructor(private readonly deps: UndoCoordinatorDeps) {}

  private get patches(): UndoPatchManager {
    const manager = this.deps.getPatchManager();
    if (!manager) throw new Error('File changes are not tracked in this session');
    return manager;
  }

  /** The file changes that can be undone, most recent first. */
  async recentChanges(limit = 10): Promise<UndoFileEntry[]> {
    return this.patches.getRecentFileList(limit);
  }

  async previewPatch(patchNumber: number): Promise<NetFileChange> {
    const preview = await this.patches.previewSinglePatch(patchNumber);
    const [change] = preview ? netFileChanges([preview]) : [];
    if (!change) throw new Error('This change can no longer be undone, because the file has changed since');
    return change;
  }

  /** Rewrite the file as it was before the change. */
  async undoPatch(patchNumber: number): Promise<void> {
    const result = await this.patches.undoSinglePatch(patchNumber);
    if (!result.success) throw new Error(result.failed_operations.join('; ') || 'The change could not be undone');
    this.deps.getAgent().noteUndoneFiles(result.reverted_files);
  }

  /** Why a rewind cannot start now: the agent is mid-turn or tools are in flight. */
  rewindBlocker(isThinking: boolean, toolCalls: ReadonlyArray<{ status: string }>): string | undefined {
    return isThinking || toolCalls.some(({ status }) => BLOCKING_TOOL_STATUSES.has(status))
      ? 'Ally is still working. Wait for it to finish, or interrupt it first.'
      : undefined;
  }

  /**
   * The messages to choose from, oldest first.
   *
   * They come from the agent's history, which is what a rewind truncates and
   * whose times decide which file changes to undo. The transcript on screen
   * also has messages that the agent never received.
   */
  rewindTargets(): RewindTarget[] {
    const messages = this.deps.getAgent().getMessages().filter(isSubmittedPrompt);
    const ids = identifyTargets(messages);
    return messages.map((message, index) => ({ id: ids[index]!, message: withSubmittedContent(message) }));
  }

  /** For each time, the files that changed after it. */
  async changedFilesSince(timestamps: ReadonlyArray<number | undefined>): Promise<string[][]> {
    const patches = await this.patches.getPatchesSinceTimestamp(0);
    return timestamps.map(timestamp => timestamp === undefined ? [] : [...new Set(
      patches.filter(patch => new Date(patch.timestamp).getTime() >= timestamp).map(patch => patch.file_path)
    )]);
  }

  /** What restoring the files to an earlier time would change. */
  async previewRewind(timestamp: number | undefined): Promise<RewindPreview> {
    const patches = timestamp === undefined ? [] : await this.patches.getPatchesSinceTimestamp(timestamp);
    if (timestamp === undefined || !patches.length) return { files: [], stuck: [] };
    const previews = await this.patches.previewUndoSinceTimestamp(timestamp) ?? [];
    const shown = new Set(previews.map(({ file_path }) => file_path));
    return {
      files: netFileChanges(previews),
      stuck: [...new Set(patches.map(({ file_path }) => file_path))].filter(path => !shown.has(path)),
    };
  }

  /**
   * Restore files (when requested) and rewind conversation history.
   *
   * A file that cannot be restored is reported, and never stops the rewind.
   */
  async performRewind(id: string, restoreFiles: boolean): Promise<RewindOutcome> {
    const agent = this.deps.getAgent();
    const target = this.rewindTargets().find(candidate => candidate.id === id);
    if (!target) throw new Error(STALE_REWIND_TARGET_MESSAGE);
    const targetTimestamp = target.message.timestamp;

    const { undoneFiles, failedRestorations } = restoreFiles && targetTimestamp !== undefined
      ? await this.restoreFiles(targetTimestamp)
      : { undoneFiles: [], failedRestorations: [] };

    // Filesystem work can yield. Resolve again immediately before truncation.
    // Agent.rewindToMessage counts every user-role turn, including model input.
    const allUsers = agent.getMessages().filter(message => message.role === 'user');
    const submitted = allUsers.filter(isSubmittedPrompt);
    const targetIndex = identifyTargets(submitted).indexOf(id);
    const current = submitted[targetIndex];
    if (!current) throw new Error(STALE_REWIND_TARGET_MESSAGE);
    const original = await agent.rewindToMessage(allUsers.indexOf(current));

    return {
      targetIndex,
      targetTimestamp,
      targetMessageContent: current.metadata?.submittedContent ?? original,
      undoneFiles,
      failedRestorations,
    };
  }

  private async restoreFiles(timestamp: number): Promise<Pick<RewindOutcome, 'undoneFiles' | 'failedRestorations'>> {
    try {
      if (!(await this.patches.getPatchesSinceTimestamp(timestamp)).length) return { undoneFiles: [], failedRestorations: [] };
      const { files: planned } = await this.previewRewind(timestamp);
      const result = await this.patches.undoOperationsSinceTimestamp(timestamp);
      const reverted = new Set(result.reverted_files);
      this.deps.getAgent().noteUndoneFiles([...reverted]);
      // When only a part of its changes could be undone, a file is still there.
      const undoneFiles = planned.filter(({ path, outcome }) => reverted.has(path) && !(outcome === 'deleted' && existsSync(path))).map(({ path, outcome }) => ({ path, outcome }));
      const failedRestorations = result.success ? [] : result.failed_operations;
      logger.info(`Rewind restored ${reverted.size} files; ${failedRestorations.length} operations failed`);
      return { undoneFiles, failedRestorations };
    } catch (error) {
      logger.error('Error restoring file changes during rewind:', error);
      return { undoneFiles: [], failedRestorations: [`the files: ${describeError(error)}`] };
    }
  }

  /** Drop any todos carried over from the rewound portion of the session. */
  clearTodos(): void {
    const todoManager = this.deps.getTodoManager?.();
    if (todoManager && typeof todoManager.setTodos === 'function') {
      todoManager.setTodos([]);
    }
  }

  /**
   * Recompute context usage from the agent's current history.
   * Returns undefined when no token manager is available.
   */
  refreshContextUsage(): number | undefined {
    const tokenManager = this.deps.getTokenManager?.();
    if (
      !tokenManager ||
      typeof tokenManager.updateTokenCount !== 'function' ||
      typeof tokenManager.getContextUsagePercentage !== 'function'
    ) {
      return undefined;
    }
    tokenManager.updateTokenCount(this.deps.getAgent().getMessages());
    return tokenManager.getContextUsagePercentage();
  }
}
