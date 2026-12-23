import { afterEach, beforeEach, expect, it } from 'vitest';
import { ServiceRegistry } from '../ServiceRegistry.js';
import { runningWork } from '../runningWork.js';

const registry = ServiceRegistry.getInstance();
const NAMES = ['background_task_registry', 'terminal_sessions'] as const;
const clear = () => NAMES.forEach(name => registry['_services'].delete(name));
beforeEach(clear);
afterEach(clear);

const tasks = (...list: { from: string; status?: string; subject: string }[]) => registry.registerInstance('background_task_registry', {
  list: () => list.map(task => ({ status: 'running', ...task })), arrivalOf: (task: object) => task,
} as never);

it('is nothing while nothing runs', () => {
  expect(runningWork(registry)).toBeUndefined();
  tasks({ from: 'agent', status: 'done', subject: 'Review' });
  expect(runningWork(registry)).toBeUndefined();
});

it('counts and names what would stop with Ally, programs in a terminal included', () => {
  tasks({ from: 'agent', subject: 'Review' }, { from: 'agent', subject: 'Test' }, { from: 'watch', subject: 'file exists: a' });
  registry.registerInstance('terminal_sessions', { running: () => ['top'] } as never);
  expect(runningWork(registry)).toEqual({ summary: '2 agents, 1 command, and 1 watch', subjects: ['Review', 'Test', 'file exists: a', 'top'] });
});
