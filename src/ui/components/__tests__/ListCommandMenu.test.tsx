import React from 'react';
import { expect, it, vi } from 'vitest';
import { mount } from './mountMenu.js';
import { ListCommandMenu } from '../ListCommandMenu.js';
import { RunCommand } from '@agent/commands/RunCommand.js';
import { TaskCommand } from '@agent/commands/TaskCommand.js';
import { TodoCommand } from '@agent/commands/TodoCommand.js';
import { MemoryCommand } from '@agent/commands/MemoryCommand.js';
import { ScheduleCommand } from '@agent/commands/ScheduleCommand.js';
import type { CommandExecutionContext } from '@agent/commands/types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType } from '@shared/index.js';

function services(map: Record<string, unknown>) {
  return { get: (key: string) => map[key] } as ServiceRegistry;
}
const enter = '\r';
const down = '\x1b[B';

it.each([new RunCommand(), new TaskCommand(), new TodoCommand(), new MemoryCommand(), new ScheduleCommand()])(
  'opens $name only in interactive mode', async command => {
    const emit = vi.fn();
    const registry = services({ activity_stream: { emit } });
    await command.execute([], [], registry);
    expect(emit).not.toHaveBeenCalled();
    const result = await command.execute([], [], registry, { interactive: true } as CommandExecutionContext);
    expect(result.response).toBeUndefined();
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      type: ActivityEventType.COMMAND_MENU_REQUEST, data: { menu: command.name.slice(1) },
    });
  });

it('confirms the specific shell before requesting termination and defaults to cancel', async () => {
  const proc = { id: 'shell-1', command: 'npm test', startTime: Date.now(), status: 'running' };
  const killProcess = vi.fn(() => true);
  const registry = services({ bash_process_manager: { listProcesses: () => [proc], getProcess: () => proc, killProcess } });
  const list = await new TaskCommand().execute(['list'], [], registry);
  expect(list.response).toContain('/task kill ' + proc.id);
  const press = mount(<ListCommandMenu menu="task" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('npm test'));
  await press(enter);
  await press(enter);
  expect(press.frame()).toContain('Cancel');
  await press(enter);
  expect(killProcess).not.toHaveBeenCalled();
  await press(enter);
  await press(down);
  await press(enter);
  expect(killProcess).toHaveBeenCalledWith(proc.id, 'SIGTERM');
});

it('uses unfinished order in /todo list and re-resolves the selected todo by ID', async () => {
  const todos = [
    { id: '1', task: 'Current', status: 'in_progress' },
    { id: '2', task: 'Pending', status: 'pending' },
  ];
  const completeTodoByIndex = vi.fn((i: number) => todos[i]);
  const registry = services({ todo_manager: { getTodos: () => todos, completeTodoByIndex, getCompletedTodos: () => [] } });
  const command = new TodoCommand();
  const { response } = await command.execute(['list'], [], registry);
  expect(response).toMatch(/0.*Current\n.*1.*Pending/);
  await command.execute(['complete', '1abc'], [], registry);
  expect(completeTodoByIndex).not.toHaveBeenCalled();
  const press = mount(<ListCommandMenu menu="todo" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Current'));
  await press(down);
  await press(enter);
  todos.reverse();
  await press(enter);
  expect(completeTodoByIndex).toHaveBeenCalledWith(1);
});

it('refuses to forget a memory updated during review', async () => {
  const record = { name: 'work', description: 'Project rules', type: 'project', body: 'Use the shared build' };
  const remove = vi.fn();
  const registry = services({ memory_service: {
    list: async () => [record], recall: async () => [{ ...record, body: 'New rules' }], delete: remove,
  } });
  const press = mount(<ListCommandMenu menu="memory" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('work'));
  await press(enter);
  expect(press.frame()).toContain(record.body);
  await press(enter);
  await press(down);
  await press(enter);
  expect(press.frame()).toContain('selection changed');
  expect(remove).not.toHaveBeenCalled();
});

it('recovers from a failed schedule load and keeps destructive actions behind confirmation', async () => {
  const listCurrentProject = vi.fn().mockRejectedValueOnce(new Error('Storage offline')).mockResolvedValue([{
    id: 't1', title: 'Nightly check', enabled: true, schedule: { type: 'daily', time: '03:00', timezone: 'UTC' },
    run_prompt: 'Inspect tests', next_run_at: new Date().toISOString(),
  }]);
  const remove = vi.fn();
  const registry = services({ scheduled_task_manager: { listCurrentProject, delete: remove } });
  const press = mount(<ListCommandMenu menu="schedule" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Storage offline'));
  await press(enter);
  await vi.waitFor(() => expect(press.frame()).toContain('Nightly check'));
  await press(enter);
  await press(down);
  await press(enter);
  expect(press.frame()).toContain('Inspect tests');
  await press(enter);
  expect(remove).not.toHaveBeenCalled();
});

it('reviews a resumable objective before activation and explains how to continue', async () => {
  const item = { runId: 'run-1', objective: 'Review changes', status: 'blocked', updatedAt: 123, nextAction: 'Read notes' };
  const resumeRun = vi.fn(async () => item);
  const registry = services({ run_supervisor: { listResumableRuns: async () => [item], resumeRun } });
  const direct = await new RunCommand().execute(['list'], [], registry);
  expect(direct.response).toContain('run-1');
  const press = mount(<ListCommandMenu menu="run" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Review changes'));
  await press(enter);
  expect(press.frame()).toContain('Read notes');
  await press(enter);
  expect(resumeRun).not.toHaveBeenCalled();
  await press(enter);
  await press(down);
  await press(enter);
  expect(resumeRun).toHaveBeenCalledExactlyOnceWith(item.runId);
  expect(press.frame()).toContain('Send a message to continue');
});

it('requires another review when the objective changes', async () => {
  const item = { runId: 'run-1', objective: 'Review changes', status: 'blocked', updatedAt: 123 };
  const resumeRun = vi.fn();
  const listResumableRuns = vi.fn().mockResolvedValueOnce([item]).mockResolvedValue([{ ...item, updatedAt: 124 }]);
  const registry = services({ run_supervisor: { listResumableRuns, resumeRun } });
  const press = mount(<ListCommandMenu menu="run" registry={registry} onClose={vi.fn()}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Review changes'));
  await press(enter);
  await press(down);
  await press(enter);
  expect(resumeRun).not.toHaveBeenCalled();
  expect(press.frame()).toContain('selection changed');
});
