/**
 * BackgroundAgentManager unit tests
 *
 * Verifies registration, the concurrency cap, drain-once result delivery,
 * status reminders, cancellation (signal-only), and shutdown.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BackgroundAgentManager, BackgroundAgentTask } from '../BackgroundAgentManager.js';
import type { Agent } from '../../agent/Agent.js';
import { WriteScope } from '../../security/WriteScope.js';

/** Minimal fake sub-agent: only the bits the manager touches. */
function fakeAgent(tokens = 0) {
  return {
    interrupt: vi.fn(),
    getTokenManager: () => ({ getCurrentTokenCount: () => tokens }),
  } as unknown as Agent;
}

function makeTask(id: string, overrides: Partial<BackgroundAgentTask> = {}): BackgroundAgentTask {
  return {
    id,
    agentType: 'agent',
    taskPrompt: 'map the repo',
    acceptingMessages: true,
    status: 'running',
    result: null,
    error: null,
    finalizationError: null,
    startTime: 1_000,
    endTime: null,
    consumed: false,
    promise: Promise.resolve(),
    subAgent: fakeAgent(),
    pooledAgent: null,
    callId: `call-${id}`,
    ...overrides,
  };
}

describe('BackgroundAgentManager', () => {
  let manager: BackgroundAgentManager;

  beforeEach(() => {
    manager = new BackgroundAgentManager(3); // small cap for testing
  });

  it('generates unique ids with the agent- prefix', () => {
    const a = manager.generateId();
    const b = manager.generateId();
    expect(a).toMatch(/^agent-\d+-[a-z0-9]+$/);
    expect(a).not.toBe(b);
  });

  it('notes in the conversation of an ended agent how a command ended that it left running', () => {
    const call = { id: 'command', toolName: 'bash', status: 'success', arguments: {}, startTime: 1, task: { id: 'shell-1', status: 'running' } };
    const other = { ...call, id: 'other' };
    const completedView = { messages: [], activeToolCalls: [call, other], isThinking: false, isCompacting: false, contextUsage: 0, statusMessages: [], marks: [] };
    const ended = makeTask('t1', { status: 'done', completedView: completedView as never });
    const unrelated = makeTask('t2', { status: 'done', completedView: { ...completedView, activeToolCalls: [other] } as never });
    const untouched = unrelated.completedView;
    manager.addTask(ended);
    manager.addTask(unrelated);
    manager.recordTaskEnd('command', { status: 'error', endTime: 9, error: 'Command exited with code 3' });
    expect(ended.completedView!.activeToolCalls.map(({ task }) => task)).toEqual([
      { id: 'shell-1', status: 'error', endTime: 9, error: 'Command exited with code 3' }, { id: 'shell-1', status: 'running' },
    ]);
    // A new object, because that is how a frozen conversation is seen to change.
    expect(ended.completedView).not.toBe(completedView);
    expect(unrelated.completedView).toBe(untouched);
  });

  it('adds, gets, and lists tasks', () => {
    const t = makeTask('t1');
    manager.addTask(t);
    expect(manager.getTask('t1')).toBe(t);
    expect(manager.listTasks()).toHaveLength(1);
    expect(manager.getRunningCount()).toBe(1);
  });

  it('throws when the running cap is reached', () => {
    manager.addTask(makeTask('t1'));
    manager.addTask(makeTask('t2'));
    manager.addTask(makeTask('t3'));
    expect(() => manager.addTask(makeTask('t4'))).toThrow(/limit reached/i);
  });

  it('allows a new task once a slot frees up (completed task evicted)', () => {
    manager.addTask(makeTask('t1', { status: 'done', endTime: 2_000 }));
    manager.addTask(makeTask('t2'));
    manager.addTask(makeTask('t3'));
    // 2 running + 1 done; running cap is 3, so this is allowed.
    expect(() => manager.addTask(makeTask('t4'))).not.toThrow();
  });

  it('drains completed results exactly once', () => {
    manager.addTask(makeTask('t1', { status: 'done', endTime: 2_000, result: 'done output' }));
    manager.addTask(makeTask('t2')); // still running — not drained

    const first = manager.drainCompletedResults();
    expect(first.map((t) => t.id)).toEqual(['t1']);

    // Second drain returns nothing (already consumed).
    expect(manager.drainCompletedResults()).toHaveLength(0);
  });

  it('acknowledges results delivered by an explicit join', () => {
    manager.addTask(makeTask('t1', { status: 'done', endTime: Date.now(), result: 'done output' }));
    manager.addTask(makeTask('t2', { status: 'done', endTime: Date.now(), result: 'other output' }));

    manager.acknowledgeCompletedResults(['t1']);

    expect(manager.drainCompletedResults().map((task) => task.id)).toEqual(['t2']);
    expect(manager.getStatusReminders().some((line) => line.text.includes('t1'))).toBe(false);
  });

  it('produces running and recently-completed status reminders', () => {
    manager.addTask(makeTask('t1'));
    manager.addTask(makeTask('t2', { status: 'done', endTime: Date.now() }));
    const reminders = manager.getStatusReminders().map(line => line.text);
    expect(reminders.some((r) => r.includes('[running]'))).toBe(true);
    expect(reminders.some((r) => r.includes('[done]'))).toBe(true);
  });

  it('keeps each status reminder to one compact line instead of reprinting the task prompt', () => {
    const longPrompt = `Audit the parser module\n\n${'Detailed instruction that must not be repeated every turn. '.repeat(40)}`;
    manager.addTask(makeTask('labelled', { taskPrompt: longPrompt, description: 'Audit parser' }));
    manager.addTask(makeTask('unlabelled', { taskPrompt: longPrompt }));
    manager.addTask(makeTask('one-line', { taskPrompt: 'x'.repeat(500), status: 'done', endTime: Date.now() }));
    const [labelled, unlabelled, oneLine] = manager.getStatusReminders().map(line => line.text) as [string, string, string];

    expect(labelled).toContain('labelled [running]: "Audit parser"');
    expect(unlabelled).toContain('[running]: "Audit the parser module …"');
    expect(oneLine).toContain('[done]');
    for (const line of [labelled, unlabelled, oneLine]) {
      expect(line).not.toContain('\n');
      expect(line).not.toContain('Detailed instruction');
      expect(line.length).toBeLessThan(260);
    }
  });

  it('cancel signals the sub-agent but leaves it running until unwind completes', () => {
    const t = makeTask('t1');
    manager.addTask(t);
    expect(manager.cancelTask('t1')).toBe(true);
    expect(t.subAgent.interrupt).toHaveBeenCalledWith({ kind: 'user_cancel' });
    // The detached run owns the terminal state transition. Keeping the task
    // running prevents it from being drained or evicted while cleanup is active.
    expect(t.status).toBe('running');
    expect(manager.drainCompletedResults()).toHaveLength(0);
    // Cancellation only signals; the detached run owns pooled-agent release.
    expect(t.pooledAgent).toBeNull();
  });

  it('cancel returns false for unknown ids', () => {
    expect(manager.cancelTask('nope')).toBe(false);
  });

  it('creates asynchronous tasks with a message admission barrier', () => {
    const task = manager.createTask({ agentType: 'agent', taskPrompt: 'x', description: 'Map handlers', subAgent: fakeAgent(), pooledAgent: null, callId: 'c1' });
    expect(task.description).toBe('Map handlers');
    expect(task.acceptingMessages).toBe(true);
    expect(task).not.toHaveProperty('mode');
    expect(task).not.toHaveProperty('detach');
  });

  it('delivers only the requesting owner results and acknowledges each once', () => {
    manager.addTask(makeTask('root-task', { ownerId: 'root', status: 'done' }));
    manager.addTask(makeTask('child-task', { ownerId: 'child', status: 'done' }));
    expect(manager.drainCompletedResults('root').map(task => task.id)).toEqual(['root-task']);
    expect(manager.getTask('child-task')?.consumed).toBe(false);
    expect(manager.drainCompletedResults('child').map(task => task.id)).toEqual(['child-task']);
    expect(manager.drainCompletedResults('root')).toEqual([]);
  });

  it('refuses a running agent whose write scope shares files with another', async () => {
    const scoped = async (id: string, ...paths: string[]) =>
      makeTask(id, { writeScope: await WriteScope.create(paths) });
    const first = await scoped('first', 'src/ui', 'README.md');
    manager.addTask(first);
    expect(() => manager.addTask(makeTask('unscoped'))).not.toThrow();
    const nested = await scoped('nested', 'src/ui/components');
    expect(() => manager.addTask(nested)).toThrow('first may also edit src/ui/components');
    const parent = await scoped('parent', 'src');
    expect(() => manager.addTask(parent)).toThrow('src/ui');
    manager.addTask(await scoped('sibling', 'src/uiless'));
    first.status = 'done';
    first.consumed = true;
    expect(() => manager.addTask(nested)).not.toThrow();
  });

  it('scopes model reminders to the owning parent without leaking sibling tasks', () => {
    manager.addTask(makeTask('root-child', { ownerId: 'root' }));
    manager.addTask(makeTask('nested-child', { ownerId: 'child' }));
    const text = (owner: string) => manager.getStatusReminders(owner).map(line => line.text).join(' ');
    expect(text('root')).toContain('root-child');
    expect(text('root')).not.toContain('nested-child');
    expect(text('child')).not.toContain('root-child');
    expect(manager.getStatusReminders()).toHaveLength(2);
  });

  it('shutdown interrupts running agents and clears tracking', async () => {
    const t1 = makeTask('t1');
    const t2 = makeTask('t2', { status: 'done', endTime: 2_000 });
    manager.addTask(t1);
    manager.addTask(t2);
    await manager.shutdown();
    expect(t1.subAgent.interrupt).toHaveBeenCalledWith({ kind: 'user_cancel' });
    expect(manager.getCount()).toBe(0);
  });
});
