import React, { useEffect, useState } from 'react';
import { MemoryCommand } from '@agent/commands/MemoryCommand.js';
import { ScheduleCommand, formatSchedule } from '@agent/commands/ScheduleCommand.js';
import { RunCommand } from '@agent/commands/RunCommand.js';
import { TaskCommand } from '@agent/commands/TaskCommand.js';
import { TodoCommand } from '@agent/commands/TodoCommand.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { formatError } from '@utils/errorUtils.js';
import { formatDuration } from '../utils/timeUtils.js';
import { ManagementMenu, type MenuPage, type MenuRow } from './ManagementMenu.js';
import { GLYPHS } from '../theme/glyphs.js';

const titles = { run: 'Resumable objectives', task: 'Background tasks', todo: 'Todos', memory: 'Project memory', schedule: 'Scheduled tasks' };

interface Props {
  menu: keyof typeof titles;
  registry: ServiceRegistry;
  onClose: () => void;
}

type Action = () => Promise<string>;

function confirm(id: string, label: string, target: string, action: Action, report = false): MenuRow {
  return {
    id, label, danger: true,
    open: () => ({
      title: label + '?',
      body: target,
      rows: [
        { id: 'back', label: 'Cancel', back: true },
        { id: 'confirm', label, danger: true, ...(report ? { report: action } : { run: action, after: { root: true } }) },
      ],
    }),
  };
}

function unchanged(expected: unknown, actual: unknown) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error('The selection changed. Refresh the list and try again.');
  }
}

// Reuse the direct commands for validation, service mutations and scheduler cleanup.
// A menu snapshots its targets and rechecks their identities before acting.
async function loadPage({ menu, registry }: Pick<Props, 'menu' | 'registry'>, refresh: () => void): Promise<MenuPage> {
  const title = titles[menu];
  const rows: MenuRow[] = [];
  let description: string | undefined;
  const command = new ({ run: RunCommand, task: TaskCommand, todo: TodoCommand, memory: MemoryCommand, schedule: ScheduleCommand }[menu])();
  const run = async (...args: string[]) => {
    const result = await command.execute(args, [], registry);
    if (result.metadata?.isError) throw new Error(result.response ?? 'Command failed');
    refresh();
    return result.confirmation ?? result.response ?? 'Done';
  };

  if (menu === 'run') {
    const supervisor = registry.get('run_supervisor');
    if (!supervisor) throw new Error('Durable run supervisor unavailable.');
    const objectives = await supervisor.listResumableRuns();
    if (!objectives.length) description = 'No resumable objectives.';
    for (const objective of objectives) {
      const { runId, status, updatedAt, nextAction } = objective;
      const detail = [status, new Date(updatedAt).toLocaleString(), runId].join(' · ');
      const review = [detail, objective.objective, nextAction && 'Next step · ' + nextAction,
        'Ally will wait for your next message before continuing.'].filter(Boolean).join('\n\n');
      rows.push({
        ...confirm('run:' + runId, 'Resume objective', review, async () => {
          unchanged(objective, (await supervisor.listResumableRuns()).find(item => item.runId === runId));
          return run('resume', runId);
        }, true),
        label: objective.objective, detail, danger: false,
      });
    }
  }

  if (menu === 'task') {
    const manager = registry.get('bash_process_manager');
    if (!manager) throw new Error('Background process manager unavailable.');
    const tasks = manager.listProcesses().filter(task => task.status !== 'exited');
    if (!tasks.length) description = 'No background commands are running.';
    for (const { id, command, startTime, status } of tasks) {
      rows.push({
        id, label: command,
        detail: [status, formatDuration(Date.now() - startTime), id].join(' · '),
        open: () => ({
          title: 'Background command', meta: id, body: command,
          rows: status === 'running' ? [
            confirm('kill', 'Stop command', id + '\n' + command, () => run('kill', id)),
          ] : [{ id: 'back', label: 'Stopping · Back', back: true }],
        }),
      });
    }
  }

  if (menu === 'todo') {
    const manager = registry.get('todo_manager');
    if (!manager) throw new Error('Todo manager unavailable.');
    const snapshot = () => manager.getTodos().map(item => ({ ...item }));
    const todos = snapshot();
    if (!todos.length) description = 'No todos yet.';
    rows.push({
      id: 'add', label: 'Add todo',
      open: () => ({
        title: 'Add todo', rows: [],
        input: {
          placeholder: 'Describe the task',
          next: value => ({
            title: 'New todo', body: value,
            rows: [{ id: 'save', label: 'Add todo', run: () => run('add', value), after: { root: true } }],
          }),
        },
      }),
    });
    const unfinished = todos.filter(todo => todo.status !== 'completed');
    for (const [index, todo] of unfinished.entries()) {
      rows.push({
        id: 'todo:' + todo.id, label: index + ' · ' + todo.task,
        detail: todo.status === 'in_progress' ? 'In progress' : 'Pending',
        open: () => ({
          title: 'Todo', body: todo.task,
          rows: [{
            id: 'complete', label: 'Mark complete', after: { root: true },
            run: async () => {
              const current = snapshot().filter(item => item.status !== 'completed');
              const position = current.findIndex(item => item.id === todo.id);
              unchanged(todo, current[position]);
              return run('complete', String(position));
            },
          }],
        }),
      });
    }
    const completed = todos.filter(todo => todo.status === 'completed');
    for (const todo of completed) {
      rows.push({
        id: 'todo:' + todo.id, label: GLYPHS.todoDone + ' ' + todo.task,
        open: () => ({ title: 'Completed', body: todo.task, rows: [] }),
      });
    }
    if (completed.length) rows.push(confirm('clear', 'Clear completed todos', completed.map(t => t.task).join('\n'), async () => {
      unchanged(completed, snapshot().filter(t => t.status === 'completed'));
      return run('clear');
    }));
    if (unfinished.length) rows.push(confirm('all', 'Clear all todos', todos.map(t => t.task).join('\n'), async () => {
      unchanged(todos, snapshot());
      return run('clear', 'all');
    }));
  }

  if (menu === 'memory') {
    const service = registry.get('memory_service');
    if (!service) throw new Error('Project memory unavailable.');
    const records = await service.list();
    if (!records.length) description = 'No memories saved for this project.';
    for (const record of records) {
      const { name, type, description, body } = record;
      rows.push({
        id: 'memory:' + name, label: name, detail: type + ' · ' + description,
        open: () => ({
          title: name, meta: type, body: description + '\n\n' + body,
          rows: [confirm('forget', 'Forget memory', name + '\n' + description, async () => {
            unchanged(record, (await service.recall({ name }))[0]);
            return run('forget', name);
          })],
        }),
      });
    }
  }

  if (menu === 'schedule') {
    const manager = registry.get('scheduled_task_manager');
    if (!manager) throw new Error('Scheduled tasks unavailable.');
    const tasks = await manager.listCurrentProject();
    if (!tasks.length) description = 'No scheduled tasks for this project.';
    for (const task of tasks) {
      const { id, title, enabled, next_run_at, last_status, run_prompt, policy_preset } = task;
      const detail = (enabled ? 'Enabled' : 'Disabled') + ' · ' + formatSchedule(task);
      const target = [title, id, detail, 'Policy · ' + policy_preset, run_prompt].join('\n');
      const perform = async (action: string) => {
        unchanged(task, (await manager.listCurrentProject()).find(entry => entry.id === id));
        return run(action, id);
      };
      rows.push({
        id: 'schedule:' + id, label: title, detail,
        open: () => ({
          title, meta: id,
          body: [detail, enabled && 'Next run · ' + new Date(next_run_at).toLocaleString(),
            'Last run · ' + last_status, 'Policy · ' + policy_preset, run_prompt].filter(Boolean).join('\n'),
          rows: [
            confirm('run', 'Run now', target, () => perform('run'), true),
            confirm('delete', 'Delete scheduled task', target, () => perform('delete')),
          ],
        }),
      });
    }
    rows.push(
      { id: 'status', label: 'Scheduler status', report: () => run('status') },
      confirm('install', 'Install scheduler', 'Install the operating system job that runs scheduled tasks.', () => run('install')),
      confirm('uninstall', 'Uninstall scheduler', 'Stop automatic runs across projects. Saved tasks will remain.', () => run('uninstall')),
    );
    if (tasks.length) rows.push(confirm('all', 'Delete all scheduled tasks',
      tasks.map(task => task.title + ' · ' + task.id).join('\n'), async () => {
        unchanged(tasks, await manager.listCurrentProject());
        return run('delete-all');
      }));
  }

  rows.push({ id: 'refresh', label: 'Refresh', run: async () => { refresh(); return ''; } });
  return { title, description, rows };
}

export function ListCommandMenu(props: Props) {
  const { menu, registry, onClose } = props;
  const [page, setPage] = useState<MenuPage>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true;
    const refresh = () => setRevision(n => n + 1);
    setPage(undefined);
    void loadPage({ menu, registry }, refresh).then(result => {
      if (live) setPage(result);
    }, error => {
      if (live) setPage({
        title: titles[menu], description: formatError(error),
        rows: [{ id: 'retry', label: 'Retry', run: async () => { refresh(); return ''; } }],
      });
    });
    return () => { live = false; };
  }, [menu, registry, revision]);
  return <ManagementMenu onClose={onClose} root={() => page ?? { title: titles[menu], meta: 'Loading…', rows: [] }}/>;
}
