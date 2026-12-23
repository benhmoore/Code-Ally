import { describe, expect, it, vi } from 'vitest';
import { IdleTaskCoordinator } from '../IdleTaskCoordinator.js';
import type { AutoToolCleanupService } from '../AutoToolCleanupService.js';
import type { SessionManager } from '../SessionManager.js';
import type { SessionTitleGenerator } from '../SessionTitleGenerator.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function titleGenerator() {
  return { isActive: false, cancel: vi.fn(), regenerateTitleBackground: vi.fn() };
}

function sessionWith(loadSession: () => Promise<unknown>) {
  return { getCurrentSession: () => 'test', loadSession } as unknown as SessionManager;
}

describe('IdleTaskCoordinator admission ownership', () => {
  it('excludes private model context before titling the session', async () => {
    const title = titleGenerator();
    const coordinator = new IdleTaskCoordinator(title as unknown as SessionTitleGenerator, null, sessionWith(async () => null));
    await coordinator.checkAndRunIdleTasks([
      { role: 'user', content: 'hook', metadata: { submittedContent: 'Review the code' } },
      { role: 'user', content: 'agent report', metadata: { source: 'agent' } },
      { role: 'tool', content: 'wire' },
      { role: 'assistant', content: 'Reviewed' },
    ]);
    expect(title.regenerateTitleBackground.mock.calls[0]?.[1]).toEqual([
      { role: 'user', content: 'Review the code' },
      { role: 'assistant', content: 'Reviewed' },
    ]);
    await coordinator.cleanup();
  });

  it('uses the live replacement of the title generator, and none once it is disabled', async () => {
    const [first, second] = [titleGenerator(), titleGenerator()];
    const conversation = [{ role: 'user' as const, content: 'Build' }, { role: 'assistant' as const, content: 'Done' }];
    const coordinator = new IdleTaskCoordinator(first as unknown as SessionTitleGenerator, null, sessionWith(async () => null));
    coordinator.setSessionTitleGenerator(second as unknown as SessionTitleGenerator);
    await coordinator.checkAndRunIdleTasks(conversation);
    expect(first.regenerateTitleBackground).not.toHaveBeenCalled();
    expect(second.regenerateTitleBackground).toHaveBeenCalledOnce();
    coordinator.setSessionTitleGenerator(null);
    await coordinator.checkAndRunIdleTasks(conversation);
    expect(second.regenerateTitleBackground).toHaveBeenCalledOnce();
    await coordinator.cleanup();
  });

  it('cleans up tool results only when the title needs no work', async () => {
    const title = titleGenerator();
    const cleanup = { isActive: false, cancel: vi.fn(), shouldAnalyze: () => true, cleanupBackground: vi.fn() };
    let session: unknown = null;
    const coordinator = new IdleTaskCoordinator(title as unknown as SessionTitleGenerator,
      cleanup as unknown as AutoToolCleanupService, sessionWith(async () => session));
    const conversation = [{ role: 'user' as const, content: 'Build' }, { role: 'assistant' as const, content: 'Done' }];
    await coordinator.checkAndRunIdleTasks(conversation);
    expect(title.regenerateTitleBackground).toHaveBeenCalledOnce();
    expect(cleanup.cleanupBackground).not.toHaveBeenCalled();
    session = { metadata: { title: 'Build' } };
    await coordinator.checkAndRunIdleTasks(conversation);
    expect(title.regenerateTitleBackground).toHaveBeenCalledOnce();
    expect(cleanup.cleanupBackground).toHaveBeenCalledOnce();
    await coordinator.cleanup();
  });

  it('invalidates an idle admission suspended in session I/O when foreground starts', async () => {
    const read = deferred<null>();
    const title = titleGenerator();
    const coordinator = new IdleTaskCoordinator(title as unknown as SessionTitleGenerator, null, sessionWith(() => read.promise));
    coordinator.notifyUserMessage();
    const pending = coordinator.checkAndRunIdleTasks([]);
    coordinator.cancel();
    coordinator.setOllamaActive(true);
    read.resolve(null);
    await pending;
    expect(title.regenerateTitleBackground).not.toHaveBeenCalled();
    await coordinator.cleanup();
  });

  it('retains and reports title preparation failures through the owning promise', async () => {
    const title = titleGenerator();
    const failure = new Error('Unreadable session manifest');
    const coordinator = new IdleTaskCoordinator(title as unknown as SessionTitleGenerator, null,
      sessionWith(vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(failure)));
    coordinator.notifyUserMessage();
    await expect(coordinator.checkAndRunIdleTasks([{ role: 'user', content: 'Build' }, { role: 'assistant', content: 'Done' }])).rejects.toBe(failure);
    expect(title.regenerateTitleBackground).not.toHaveBeenCalled();
    await coordinator.cleanup();
  });

  it('shutdown waits for suspended admission and prevents all later work', async () => {
    const read = deferred<null>();
    const title = titleGenerator();
    const coordinator = new IdleTaskCoordinator(title as unknown as SessionTitleGenerator, null, sessionWith(() => read.promise));
    const admission = coordinator.checkAndRunIdleTasks([]);
    let settled = false;
    const closing = coordinator.cleanup().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    read.resolve(null);
    await Promise.all([admission, closing]);
    await coordinator.checkAndRunIdleTasks([]);
    expect(title.regenerateTitleBackground).not.toHaveBeenCalled();
  });
});
