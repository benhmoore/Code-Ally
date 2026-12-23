import { beforeEach, describe, expect, it } from 'vitest';
import { RunSupervisor } from '../RunSupervisor.js';
import { ServiceRegistry } from '../ServiceRegistry.js';

describe('RunSupervisor', () => {
  let supervisor: RunSupervisor;
  const provide = (name: string, service: unknown) =>
    ServiceRegistry.getInstance().registerInstance(name as never, service as never);
  const background = (task: { status: string; blocksCompletion: boolean; resultPending?: boolean }) =>
    provide('background_task_registry', { list: () => [task] });

  beforeEach(() => {
    (ServiceRegistry.getInstance() as unknown as { _services: Map<string, unknown> })._services.clear();
    supervisor = new RunSupervisor();
  });

  it('keeps the whole claim as the outcome of a completed run', () => {
    const run = supervisor.start('Migrate');
    expect(supervisor.active).toBe(run);
    expect(supervisor.outcome).toBeUndefined();
    const claim = { summary: 'Migrated', evidence: ['npm test'], remainingRisks: ['Slow on first start'] };
    expect(supervisor.complete(claim)).toEqual([]);
    expect(supervisor.outcome).toEqual({ kind: 'completed', ...claim });
    expect(run.outcome).toBe(supervisor.outcome);
    expect(supervisor.active).toBeUndefined();
  });

  it.each([
    { name: 'an open todo', todos: ['completed', 'in_progress'], blocker: /1 todo item/ },
    { name: 'a required command that still runs', task: { status: 'running', blocksCompletion: true }, blocker: /1 required background task\(s\) are still running/ },
    { name: 'a required result nobody has read', task: { status: 'completed', blocksCompletion: true, resultPending: true }, blocker: /1 required background result\(s\) await delivery/ },
  ])('refuses completion with $name and goes on', ({ todos, task, blocker }) => {
    if (todos) provide('todo_manager', { getTodos: () => todos.map(status => ({ status })) });
    if (task) background(task);
    const run = supervisor.start('Build');
    expect(supervisor.complete({ summary: 'Done' })).toEqual([expect.stringMatching(blocker)]);
    expect(supervisor.active).toBe(run);

    provide('todo_manager', { getTodos: () => [{ status: 'completed' }] });
    background({ status: 'completed', blocksCompletion: true, resultPending: false });
    expect(supervisor.complete({ summary: 'Done' })).toEqual([]);
  });

  it('does not let an ordinary background server hold completion open', () => {
    background({ status: 'running', blocksCompletion: false });
    supervisor.start('Start the server');
    expect(supervisor.complete({ summary: 'It runs' })).toEqual([]);
  });

  it('lets the first outcome stand, until another run starts', () => {
    expect(supervisor.complete({ summary: 'Nothing was asked' })).toEqual(['No run is active']);
    supervisor.cancel('Nothing to cancel');
    expect(supervisor.outcome).toBeUndefined();

    supervisor.start('First');
    supervisor.cancel('Interrupted');
    supervisor.fail('Too late');
    expect(supervisor.complete({ summary: 'Too late' })).toEqual(['No run is active']);
    expect(supervisor.outcome).toEqual({ kind: 'cancelled', reason: 'Interrupted' });

    supervisor.start('Second');
    expect(supervisor.outcome).toBeUndefined();
  });

  it('keeps keys out of the reasons it is given', () => {
    const said = 'The server refused the key sk-fixture0123456789abcdef';
    for (const end of ['block', 'cancel', 'fail'] as const) {
      supervisor.start('Reach the server');
      supervisor[end](said);
      expect(JSON.stringify(supervisor.outcome)).toContain('The server refused');
      expect(JSON.stringify(supervisor.outcome)).not.toContain('sk-fixture');
    }
  });
});
