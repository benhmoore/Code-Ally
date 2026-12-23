/**
 * Tests for UndoCoordinator - what undo and rewind do to files and history.
 *
 * This is a destructive, user-facing path (undo rewrites files on disk), so the
 * tests pin down exactly what is applied, what is reported, and what state is
 * left behind on failure.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { netFileChanges, UndoCoordinator } from '../UndoCoordinator.js';
import type { UndoPatchManager, RewindableAgent } from '../UndoCoordinator.js';
import type { Message } from '../../types/index.js';
import type { UndoFileEntry, UndoPreview, UndoResult } from '../PatchManager.js';

vi.mock('../Logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function makeFileEntry(patchNumber: number, filePath: string): UndoFileEntry {
  return {
    patch_number: patchNumber,
    file_path: filePath,
    operation_type: 'edit',
    timestamp: new Date(patchNumber).toISOString(),
    stats: { additions: 1, deletions: 0 } as UndoFileEntry['stats'],
  };
}

function makePreview(patchNumber: number, filePath: string): UndoPreview {
  return {
    operation_type: 'edit',
    file_path: filePath,
    patch_number: patchNumber,
    timestamp: new Date(patchNumber).toISOString(),
    current_content: 'after',
    predicted_content: 'before',
    exists: true,
    remains: true,
  };
}

function makeResult(overrides: Partial<UndoResult> = {}): UndoResult {
  return {
    success: true,
    reverted_files: [],
    failed_operations: [],
    ...overrides,
  };
}

function makePatchManager(overrides: Partial<UndoPatchManager> = {}): UndoPatchManager {
  return {
    previewSinglePatch: vi.fn(async () => null),
    undoSinglePatch: vi.fn(async () => makeResult()),
    getRecentFileList: vi.fn(async () => []),
    getPatchesSinceTimestamp: vi.fn(async () => []),
    previewUndoSinceTimestamp: vi.fn(async () => null),
    undoOperationsSinceTimestamp: vi.fn(async () => makeResult()),
    ...overrides,
  };
}

function userMessage(content: string, timestamp: number): Message {
  return { role: 'user', content, timestamp } as Message;
}

function makeAgent(messages: Message[]): RewindableAgent & { rewindToMessage: ReturnType<typeof vi.fn> } {
  const state = { messages };
  const agent = {
    getMessages: () => state.messages,
    noteUndoneFiles: vi.fn(),
    rewindToMessage: vi.fn(async (index: number) => {
      const target = state.messages.filter((m) => m.role === 'user')[index];
      if (!target) throw new Error(`Invalid message index: ${index}`);
      const cutoff = state.messages.indexOf(target);
      state.messages = state.messages.slice(0, cutoff);
      return String(target.content);
    }),
  };
  return agent as RewindableAgent & { rewindToMessage: ReturnType<typeof vi.fn> };
}

function makeCoordinator(
  patchManager: UndoPatchManager | null,
  agent: RewindableAgent = makeAgent([]),
  extra: { todoManager?: unknown; tokenManager?: unknown } = {}
) {
  return new UndoCoordinator({
    getPatchManager: () => patchManager,
    getAgent: () => agent,
    getTodoManager: () => extra.todoManager as never,
    getTokenManager: () => extra.tokenManager as never,
  });
}

describe('UndoCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('undoing one change', () => {
    it('lists the recent changes, ten unless asked for another number', async () => {
      const entries = [makeFileEntry(2, 'src/b.ts'), makeFileEntry(1, 'src/a.ts')];
      const patchManager = makePatchManager({ getRecentFileList: vi.fn(async () => entries) });
      const coordinator = makeCoordinator(patchManager);
      await expect(coordinator.recentChanges()).resolves.toEqual(entries);
      expect(patchManager.getRecentFileList).toHaveBeenLastCalledWith(10);
      await coordinator.recentChanges(3);
      expect(patchManager.getRecentFileList).toHaveBeenLastCalledWith(3);
    });

    it('previews the selected change without writing anything', async () => {
      const preview = makePreview(7, 'src/a.ts');
      const patchManager = makePatchManager({ previewSinglePatch: vi.fn(async () => preview) });
      const coordinator = makeCoordinator(patchManager);
      await coordinator.recentChanges();
      await expect(coordinator.previewPatch(7)).resolves.toEqual({ path: 'src/a.ts', outcome: 'restored', before: 'after', after: 'before' });
      expect(patchManager.previewSinglePatch).toHaveBeenCalledWith(7);
      expect(patchManager.undoSinglePatch).not.toHaveBeenCalled();
      expect(patchManager.undoOperationsSinceTimestamp).not.toHaveBeenCalled();
    });

    it('says why there is no preview', async () => {
      await expect(makeCoordinator(makePatchManager()).previewPatch(3)).rejects.toThrow('can no longer be undone');
      const failing = makePatchManager({ previewSinglePatch: vi.fn(async () => { throw new Error('disk on fire'); }) });
      await expect(makeCoordinator(failing).previewPatch(3)).rejects.toThrow('disk on fire');
    });

    it('undoes the selected change', async () => {
      const patchManager = makePatchManager({
        undoSinglePatch: vi.fn(async () => makeResult({ reverted_files: ['src/a.ts'] })),
      });
      const agent = makeAgent([]);
      await makeCoordinator(patchManager, agent).undoPatch(5);
      expect(patchManager.undoSinglePatch).toHaveBeenCalledExactlyOnceWith(5);
      expect(agent.noteUndoneFiles).toHaveBeenCalledExactlyOnceWith(['src/a.ts']);
    });

    it('rejects with every reason when the change could not be undone', async () => {
      const refusing = makePatchManager({
        undoSinglePatch: vi.fn(async () => makeResult({ success: false, failed_operations: ['bad hunk', 'missing file'] })),
      });
      await expect(makeCoordinator(refusing).undoPatch(2)).rejects.toThrow('bad hunk; missing file');
      const failing = makePatchManager({ undoSinglePatch: vi.fn(async () => { throw new Error('patch file corrupted'); }) });
      await expect(makeCoordinator(failing).undoPatch(9)).rejects.toThrow('patch file corrupted');
    });

    it('tells a session that tracks no changes from one without any', async () => {
      const coordinator = makeCoordinator(null);
      await expect(coordinator.recentChanges()).rejects.toThrow('not tracked');
      await expect(coordinator.previewPatch(1)).rejects.toThrow('not tracked');
      await expect(coordinator.undoPatch(1)).rejects.toThrow('not tracked');
    });
  });

  describe('netFileChanges', () => {
    const change = (file_path: string, current_content: string, predicted_content: string): UndoPreview =>
      ({ ...makePreview(1, file_path), current_content, predicted_content });

    it('collapses sequential changes into what happens to the file', () => {
      expect(netFileChanges([change('a.ts', 'two', 'one'), change('a.ts', 'one', 'zero')]))
        .toEqual([{ path: 'a.ts', outcome: 'restored', before: 'two', after: 'zero' }]);
    });

    it('keeps files apart, most recently changed first', () => {
      expect(netFileChanges([change('b.ts', '2', '1'), change('a.ts', '2', '1'), change('b.ts', '1', '0')])).toEqual([
        { path: 'b.ts', outcome: 'restored', before: '2', after: '0' },
        { path: 'a.ts', outcome: 'restored', before: '2', after: '1' },
      ]);
    });

    it('tells a file that comes or goes from one that is emptied, over all its changes', () => {
      const step = (exists: boolean, remains: boolean) => ({ ...makePreview(1, 'a.ts'), exists, remains });
      const outcome = (...steps: UndoPreview[]) => netFileChanges(steps).map(change => change.outcome);
      expect(outcome(step(true, true), step(true, false))).toEqual(['deleted']);
      expect(outcome(step(false, true), step(true, true))).toEqual(['recreated']);
      expect(outcome({ ...step(true, true), predicted_content: '' })).toEqual(['restored']);
      // Made and deleted since.
      expect(outcome(step(false, true), step(true, false))).toEqual([]);
    });

    it('has nothing to show without previews', () => {
      expect(netFileChanges([])).toEqual([]);
    });
  });

  describe('rewindBlocker', () => {
    it('allows a rewind when idle', () => {
      expect(makeCoordinator(null).rewindBlocker(false, [{ status: 'completed' }, { status: 'error' }])).toBeUndefined();
    });

    it('waits while the agent is thinking', () => {
      expect(makeCoordinator(null).rewindBlocker(true, [])).toContain('still working');
    });

    it.each(['executing', 'pending', 'validating'])('waits for a tool call that is %s', (status) => {
      expect(makeCoordinator(null).rewindBlocker(false, [{ status }])).toContain('still working');
    });
  });

  describe('rewindTargets', () => {
    it('offers what the user submitted, as it was submitted', () => {
      const history = [
        userMessage('First', 1),
        { ...userMessage('Observation', 2), metadata: { visionObservation: true } },
        { role: 'assistant', content: 'hi' } as Message,
        { ...userMessage('Exact input + hook', 3), metadata: { submittedContent: 'Exact input' } },
        { ...userMessage('Background update', 4), metadata: { backgroundTaskResult: true } },
      ];
      const targets = makeCoordinator(null, makeAgent(history)).rewindTargets();
      expect(targets.map(({ message }) => message.content)).toEqual(['First', 'Exact input']);
      expect(history[3]!.content).toBe('Exact input + hook');
    });

    it('offers nothing when nothing was submitted', () => {
      expect(makeCoordinator(null, makeAgent([])).rewindTargets()).toEqual([]);
    });
  });

  // Choosing takes time. When the history shifts meanwhile, a wrong target
  // reverts the user's files to the wrong point in time.
  describe('rewind target identity', () => {
    it('follows the selected message when earlier history is dropped', async () => {
      const agent = makeAgent([userMessage('one', 1), userMessage('two', 2), userMessage('three', 3)]);
      const coordinator = makeCoordinator(makePatchManager(), agent);
      const chosen = coordinator.rewindTargets()[2]!;
      // Compaction drops the oldest message before the rewind is confirmed.
      agent.getMessages = () => [userMessage('two', 2), userMessage('three', 3)];
      const outcome = await coordinator.performRewind(chosen.id, true);
      expect(agent.rewindToMessage).toHaveBeenCalledWith(1);
      expect(outcome.targetTimestamp).toBe(3);
    });

    it('resolves the message again after file work', async () => {
      const synthetic = { ...userMessage('Observation', 2), metadata: { visionObservation: true } };
      const target = { ...userMessage('Exact input + hook', 3), metadata: { submittedContent: 'Exact input' } };
      const history = [userMessage('First', 1), synthetic, target];
      const agent = makeAgent(history);
      const patchManager = makePatchManager({
        getPatchesSinceTimestamp: vi.fn(async () => {
          history.unshift({ ...userMessage('Agent report', 0), metadata: { source: 'agent' } });
          return [];
        }),
      });
      const coordinator = makeCoordinator(patchManager, agent);
      const outcome = await coordinator.performRewind(coordinator.rewindTargets()[1]!.id, true);
      expect(patchManager.getPatchesSinceTimestamp).toHaveBeenCalledWith(3);
      // The agent counts every user message, also those that were not submitted.
      expect(agent.rewindToMessage).toHaveBeenCalledWith(3);
      expect(outcome.targetMessageContent).toBe('Exact input');
      expect(outcome.targetIndex).toBe(1);
    });

    it('refuses to rewind when the selected message is gone', async () => {
      const agent = makeAgent([userMessage('one', 1), userMessage('two', 2)]);
      const coordinator = makeCoordinator(makePatchManager(), agent);
      const chosen = coordinator.rewindTargets()[1]!;
      agent.getMessages = () => [userMessage('one', 1)];
      await expect(coordinator.performRewind(chosen.id, true)).rejects.toThrow('no longer in the conversation history');
      expect(agent.rewindToMessage).not.toHaveBeenCalled();
    });

    it('keeps identical prompts apart, even at the same time', async () => {
      const agent = makeAgent([userMessage('continue', 1), userMessage('continue', 2), userMessage('continue', 2)]);
      const coordinator = makeCoordinator(makePatchManager(), agent);
      const ids = coordinator.rewindTargets().map(({ id }) => id);
      expect(new Set(ids).size).toBe(3);
      await coordinator.performRewind(ids[2]!, false);
      expect(agent.rewindToMessage).toHaveBeenCalledWith(2);
    });
  });

  describe('file changes since a message', () => {
    const patches = ([[10, 'a.ts'], [25, 'b.ts'], [26, 'b.ts']] as const).map(([timestamp, file_path]) =>
      ({ timestamp: new Date(timestamp).toISOString(), file_path }) as never);

    it('names each file once, including those of later turns', async () => {
      const patchManager = makePatchManager({ getPatchesSinceTimestamp: vi.fn(async () => patches) });
      await expect(makeCoordinator(patchManager).changedFilesSince([5, 20, 30, undefined]))
        .resolves.toEqual([['a.ts', 'b.ts'], ['b.ts'], [], []]);
      expect(patchManager.getPatchesSinceTimestamp).toHaveBeenCalledOnce();
    });

    it('previews nothing when nothing changed, and names the files that cannot be undone', async () => {
      const quiet = makePatchManager();
      await expect(makeCoordinator(quiet).previewRewind(5)).resolves.toEqual({ files: [], stuck: [] });
      await expect(makeCoordinator(quiet).previewRewind(undefined)).resolves.toEqual({ files: [], stuck: [] });
      expect(quiet.previewUndoSinceTimestamp).not.toHaveBeenCalled();
      const getPatchesSinceTimestamp = vi.fn(async () => patches);
      await expect(makeCoordinator(makePatchManager({ getPatchesSinceTimestamp })).previewRewind(5))
        .resolves.toEqual({ files: [], stuck: ['a.ts', 'b.ts'] });
      await expect(makeCoordinator(makePatchManager({ getPatchesSinceTimestamp, previewUndoSinceTimestamp: vi.fn(async () => [makePreview(1, 'a.ts')]) })).previewRewind(5))
        .resolves.toMatchObject({ files: [{ path: 'a.ts' }], stuck: ['b.ts'] });
    });
  });

  describe('performRewind', () => {
    const rewind = (patchManager: UndoPatchManager, agent: RewindableAgent, index: number, restoreFiles = true) => {
      const coordinator = makeCoordinator(patchManager, agent);
      return coordinator.performRewind(coordinator.rewindTargets()[index]!.id, restoreFiles);
    };
    const changed = () => vi.fn(async () => [{ patch_number: 1 } as never]);

    it('restores files since the target timestamp and rewinds history', async () => {
      const agent = makeAgent([
        userMessage('first', 100),
        { role: 'assistant', content: 'ok' } as Message,
        userMessage('second', 200),
        { role: 'assistant', content: 'done' } as Message,
      ]);
      const patchManager = makePatchManager({
        getPatchesSinceTimestamp: changed(),
        previewUndoSinceTimestamp: vi.fn(async () => [makePreview(1, 'src/a.ts')]),
        undoOperationsSinceTimestamp: vi.fn(async () => makeResult({ reverted_files: ['src/a.ts'] })),
      });
      const outcome = await rewind(patchManager, agent, 1);
      expect(patchManager.getPatchesSinceTimestamp).toHaveBeenCalledWith(200);
      expect(patchManager.undoOperationsSinceTimestamp).toHaveBeenCalledWith(200);
      expect(agent.rewindToMessage).toHaveBeenCalledWith(1);
      expect(outcome).toEqual({
        targetIndex: 1, targetTimestamp: 200, targetMessageContent: 'second', undoneFiles: [{ path: 'src/a.ts', outcome: 'restored' }], failedRestorations: [],
      });
      expect(agent.getMessages().map(message => message.content)).toEqual(['first', 'ok']);
    });

    it('reports each file once when several changes touched it', async () => {
      const patchManager = makePatchManager({
        getPatchesSinceTimestamp: changed(),
        previewUndoSinceTimestamp: vi.fn(async () => [makePreview(2, 'src/a.ts'), { ...makePreview(1, 'src/a.ts'), remains: false }]),
        undoOperationsSinceTimestamp: vi.fn(async () => makeResult({ reverted_files: ['src/a.ts', 'src/a.ts'] })),
      });
      expect((await rewind(patchManager, makeAgent([userMessage('first', 100)]), 0)).undoneFiles).toEqual([{ path: 'src/a.ts', outcome: 'deleted' }]);
    });

    it('leaves the files alone unless they are asked for', async () => {
      const agent = makeAgent([userMessage('first', 100), userMessage('second', 200)]);
      const patchManager = makePatchManager();
      const outcome = await rewind(patchManager, agent, 0, false);
      expect(patchManager.getPatchesSinceTimestamp).not.toHaveBeenCalled();
      expect(patchManager.undoOperationsSinceTimestamp).not.toHaveBeenCalled();
      expect(outcome.undoneFiles).toEqual([]);
      expect(agent.rewindToMessage).toHaveBeenCalledWith(0);
    });

    it('reports partial restoration failures without aborting the rewind', async () => {
      const agent = makeAgent([userMessage('first', 100)]);
      const outcome = await rewind(makePatchManager({
        getPatchesSinceTimestamp: changed(),
        previewUndoSinceTimestamp: vi.fn(async () => [makePreview(1, 'src/a.ts')]),
        undoOperationsSinceTimestamp: vi.fn(async () =>
          makeResult({ success: false, reverted_files: ['src/a.ts'], failed_operations: ['src/b.ts'] })),
      }), agent, 0);
      expect(outcome).toMatchObject({ undoneFiles: [{ path: 'src/a.ts', outcome: 'restored' }], failedRestorations: ['src/b.ts'] });
      expect(agent.rewindToMessage).toHaveBeenCalled();
    });

    it('surfaces a restoration crash but still rewinds the conversation', async () => {
      const agent = makeAgent([userMessage('first', 100)]);
      const outcome = await rewind(makePatchManager({
        getPatchesSinceTimestamp: vi.fn(async () => { throw new Error('index gone'); }),
      }), agent, 0);
      expect(outcome.failedRestorations).toEqual(['the files: index gone']);
      expect(agent.rewindToMessage).toHaveBeenCalledWith(0);
    });

    it('propagates a history rewind failure to the caller', async () => {
      const agent = makeAgent([userMessage('first', 100)]);
      agent.rewindToMessage.mockRejectedValueOnce(new Error('save failed'));
      await expect(rewind(makePatchManager(), agent, 0)).rejects.toThrow('save failed');
    });
  });

  describe('post-rewind cleanup', () => {
    it('clears todos when a todo manager is registered', () => {
      const setTodos = vi.fn();
      makeCoordinator(null, makeAgent([]), { todoManager: { setTodos } }).clearTodos();
      expect(setTodos).toHaveBeenCalledWith([]);
    });

    it('is a no-op without a todo manager', () => {
      expect(() => makeCoordinator(null).clearTodos()).not.toThrow();
    });

    it('recomputes context usage from the rewound history', () => {
      const agent = makeAgent([userMessage('first', 100)]);
      const tokenManager = {
        updateTokenCount: vi.fn(),
        getContextUsagePercentage: vi.fn(() => 42),
      };

      const usage = makeCoordinator(null, agent, { tokenManager }).refreshContextUsage();

      expect(tokenManager.updateTokenCount).toHaveBeenCalledWith(agent.getMessages());
      expect(usage).toBe(42);
    });

    it('returns undefined without a token manager', () => {
      expect(makeCoordinator(null).refreshContextUsage()).toBeUndefined();
    });
  });
});
