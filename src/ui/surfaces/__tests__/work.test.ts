/** The surfaces of work in progress: background commands, todos, memories, schedules and objectives. */
import { describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType } from '@shared/index.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { memoryPage } from '../memory.js';
import { objectivesPage } from '../objectives.js';
import { processesPage } from '../processes.js';
import { SchedulerInstaller } from '@services/SchedulerInstaller.js';
import { schedulesPage } from '../schedules.js';
import { todosPage } from '../todos.js';
import { exitPage } from '../exit.js';
import { contextOf, registryOf } from './context.js';

it('keeps the question before leaving true while work ends and starts', async () => {
  vi.useFakeTimers();
  try {
    let programs = ['npm test', 'top'];
    const exit = vi.fn();
    const at = walk(exitPage(registryOf({ terminal_sessions: { running: () => programs } }), exit));
    expect(await at.page()).toMatchObject({ title: 'Exit and stop 2 commands?', body: { text: 'npm test\ntop' } });
    programs = ['top'];
    vi.advanceTimersByTime(500);
    expect(await at.page()).toMatchObject({ title: 'Exit and stop 1 command?', body: { text: 'top' } });
    // Still a question: closing it would give the next Enter to the prompt.
    programs = [];
    vi.advanceTimersByTime(500);
    expect(await at.page()).toMatchObject({ title: 'Exit Ally?', text: 'Nothing runs in the background any more.' });
    expect(await at.ids()).toEqual(['cancel', 'confirm']);
    await at.choose('confirm');
    expect(exit).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

describe('background commands', () => {
  const proc = { id: 'shell-1', command: 'npm test', startTime: Date.now(), status: 'running' };

  it('names the command it stops and defaults to not stopping it', async () => {
    const killProcess = vi.fn(() => true);
    const manager = { listProcesses: () => [proc], getProcess: () => proc, killProcess };
    const at = walk(processesPage(contextOf({ bash_process_manager: manager })));
    await at.choose('shell-1');
    expect(await at.page()).toMatchObject({ title: 'Stop this command?', body: { text: 'npm test' } });
    expect((await at.ids())[0]).toBe('cancel');
    await at.choose('cancel');
    expect(killProcess).not.toHaveBeenCalled();
    await at.choose('shell-1', 'confirm');
    expect(killProcess).toHaveBeenCalledWith('shell-1', 'SIGTERM');
    expect(await at.title()).toBe('Background commands');
  });

  it('follows commands as they end and cannot stop one twice', async () => {
    const stream = new ActivityStream();
    let processes = [proc, { ...proc, id: 'shell-2', status: 'stopping' }, { ...proc, id: 'shell-3', status: 'exited' }];
    const at = walk(processesPage(contextOf({ activity_stream: stream, bash_process_manager: { listProcesses: () => processes } })));
    expect(await at.ids()).toEqual(['shell-1', 'shell-2']);
    expect((await at.row('shell-2')).unavailable).toBe('stopping');
    processes = [];
    stream.emit({ id: 'exit', type: ActivityEventType.BACKGROUND_PROCESS_EXIT, timestamp: 1, data: {} });
    expect(await at.page()).toMatchObject({ rows: [], empty: 'No background commands are running.' });
  });
});

describe('todos', () => {
  const setup = () => {
    let todos = [
      { id: '1', task: 'Current', status: 'in_progress' },
      { id: '2', task: 'Pending', status: 'pending' },
      { id: '3', task: 'Finished', status: 'completed' },
    ];
    const manager = {
      getTodos: () => todos,
      getCompletedTodos: () => todos.filter(({ status }) => status === 'completed'),
      completeTodoById: vi.fn((id: string) => {
        const todo = todos.find(todo => todo.id === id)!;
        todo.status = 'completed';
        return todo;
      }),
      clearTodos: vi.fn(),
    };
    return { manager, change: (next: typeof todos) => { todos = next; }, at: walk(todosPage(contextOf({ todo_manager: manager }))) };
  };

  it('finds the chosen todo again when the list has moved', async () => {
    const { at, manager, change } = setup();
    expect(await at.page()).toMatchObject({ title: 'Todos', meta: '2 open' });
    expect((await at.row('todo:3')).unavailable).toBe('done');
    change([...manager.getTodos()].reverse());
    await at.choose('todo:2');
    expect(manager.completeTodoById).toHaveBeenCalledWith('2');
    expect((await at.row('todo:2')).unavailable).toBe('done');
  });

  it('does not complete or clear what has changed since it was read', async () => {
    const { at, manager, change } = setup();
    await at.choose('all');
    expect(await at.page()).toMatchObject({ text: '3 todos will be removed from the list, 2 of them unfinished.' });
    change([{ id: '9', task: 'New', status: 'pending' }]);
    await at.choose('confirm');
    expect(await at.problem()).toContain('changed in the meantime');
    expect(manager.clearTodos).not.toHaveBeenCalled();
  });
});

describe('memory', () => {
  const record = { name: 'work', description: 'Project rules', type: 'project', body: 'Use the shared build' };

  it('reads a memory and removes it only as it was read', async () => {
    let body = record.body;
    const remove = vi.fn(async () => true);
    const at = walk(memoryPage(contextOf({ memory_service: {
      list: async () => [record], recall: async () => [{ ...record, body }], delete: remove,
    } })));
    await at.choose('work');
    expect(await at.page()).toMatchObject({ title: 'work', body: { markdown: expect.stringContaining(record.body) } });
    await at.choose('remove');
    body = 'New rules';
    await at.choose('confirm');
    expect(await at.problem()).toContain('changed in the meantime');
    expect(remove).not.toHaveBeenCalled();
    body = record.body;
    await at.choose('confirm');
    expect(remove).toHaveBeenCalledWith('work');
  });
});

describe('schedules', () => {
  const status = vi.spyOn(SchedulerInstaller.prototype, 'status').mockResolvedValue({ platform: 'darwin', installed: false, detail: '' });
  const task = {
    id: 't1', title: 'Nightly check', enabled: true, schedule: { type: 'daily', time: '03:00', timezone: 'UTC' },
    run_prompt: 'Inspect tests', next_run_at: '2026-01-01T03:00:00Z', last_status: 'never_run', policy_preset: 'read-only',
  };

  it('shows a task in full and asks before it runs or removes it', async () => {
    const remove = vi.fn(async () => true);
    const at = walk(schedulesPage(contextOf({ scheduled_task_manager: { listCurrentProject: async () => [task], delete: remove } })));
    await at.choose('t1');
    expect(await at.page()).toMatchObject({ title: 'Nightly check', meta: 'enabled', body: { text: 'Inspect tests' } });
    expect(await at.page()).toMatchObject({ facts: expect.arrayContaining([{ label: 'Last run', value: 'never run' }]) });
    await at.choose('run');
    expect(await at.title()).toBe('Run "Nightly check" now?');
    at.back();
    await at.choose('remove', 'cancel');
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the scheduler reachable without any task, and reports a failed read', async () => {
    const listCurrentProject = vi.fn().mockRejectedValueOnce(new Error('Storage offline')).mockResolvedValue([]);
    const context = contextOf({ scheduled_task_manager: { listCurrentProject } });
    expect(await walk(schedulesPage(context)).problem()).toBe('Storage offline');
    const at = walk(schedulesPage(context));
    expect(await at.page()).toMatchObject({ empty: 'No scheduled tasks in this project.', rows: [] });
    expect((await at.row('uninstall')).unavailable).toBe('not installed');
    status.mockResolvedValue({ platform: 'darwin', installed: true, detail: '' });
    expect((await walk(schedulesPage(context)).row('uninstall')).unavailable).toBeUndefined();
    expect(await at.ids()).toEqual(['status', 'install', 'uninstall']);
  });
});

describe('objectives', () => {
  const item = { runId: 'run-1', objective: 'Review changes', status: 'blocked', updatedAt: 123, nextAction: 'Read notes' };

  it('resumes one after a review and says how to continue', async () => {
    const resumeRun = vi.fn(async () => item);
    const at = walk(objectivesPage(contextOf({ run_supervisor: { listResumableRuns: async () => [item], resumeRun } })));
    await at.choose('run-1');
    expect(await at.page()).toMatchObject({ title: 'Resume this objective?', body: { text: 'Review changes\n\nNext step: Read notes' } });
    await at.choose('cancel');
    expect(resumeRun).not.toHaveBeenCalled();
    await at.choose('run-1', 'confirm');
    expect(resumeRun).toHaveBeenCalledExactlyOnceWith('run-1');
    const shown = await at.page();
    expect(JSON.stringify([shown, at.notices])).toMatch(/message/i);
  });

  it('needs another review when the objective changed', async () => {
    const resumeRun = vi.fn();
    const listResumableRuns = vi.fn().mockResolvedValueOnce([item]).mockResolvedValueOnce([item]).mockResolvedValue([{ ...item, nextAction: 'Delete notes' }]);
    const at = walk(objectivesPage(contextOf({ run_supervisor: { listResumableRuns, resumeRun } })));
    await at.choose('run-1', 'confirm');
    expect(await at.problem()).toContain('changed in the meantime');
    expect(resumeRun).not.toHaveBeenCalled();
  });
});
