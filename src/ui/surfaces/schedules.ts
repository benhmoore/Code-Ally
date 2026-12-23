import { formatSchedule, ScheduleCommand } from '@agent/commands/ScheduleCommand.js';
import type { ScheduledTask } from '@services/ScheduledTaskManager.js';
import { ActivityEventType } from '@shared/index.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { onActivity, runCommand, unchanged, type SurfaceContext } from './context.js';

export const schedulesPage = ({ registry }: SurfaceContext): PageSource => ({
  subject: 'scheduled tasks',
  subscribe: onActivity(registry, ActivityEventType.SCHEDULED_TASKS_UPDATED),
  load: async () => {
    const manager = registry.get('scheduled_task_manager');
    if (!manager) throw new Error('Scheduled tasks are unavailable');
    const tasks = await manager.listCurrentProject();
    const run = (args: string[], to?: 'stay' | 'root') => runCommand(new ScheduleCommand(), registry, args, to);
    const rows: Row[] = tasks.map(task => ({
      id: task.id, label: task.title, meta: `${task.enabled ? 'enabled' : 'disabled'} · ${formatSchedule(task)}`, detail: task.run_prompt,
      open: { verb: 'open', page: taskPage(task, async action => {
        unchanged(task, (await manager.listCurrentProject()).find(({ id }) => id === task.id));
        return run([action, task.id], 'root');
      }) },
    }));
    if (tasks.length) rows.push({ id: 'all', label: 'Delete all scheduled tasks…', danger: true, open: { verb: 'review', page: confirm({
      question: `Delete ${plural(tasks.length, 'scheduled task')}?`,
      effect: 'They will no longer run in this project.',
      verb: 'Delete',
      details: { text: tasks.map(task => task.title).join('\n') },
      run: async () => {
        unchanged(tasks, await manager.listCurrentProject());
        return run(['delete-all'], 'root');
      },
    }) } });
    rows.push({ id: 'status', label: 'Scheduler status', run: { label: 'show', run: () => run(['status']) } },
      { id: 'install', label: 'Install the scheduler…', open: { verb: 'review', page: confirm({
        question: 'Install the scheduler?',
        effect: 'The operating system will run scheduled tasks when Ally is closed.',
        verb: 'Install',
        run: () => run(['install'], 'root'),
      }) } },
      { id: 'uninstall', label: 'Uninstall the scheduler…', danger: true, open: { verb: 'review', page: confirm({
        question: 'Uninstall the scheduler?',
        effect: 'Scheduled tasks stop running in every project. They stay saved.',
        verb: 'Uninstall',
        run: () => run(['uninstall'], 'root'),
      }) } });
    return { kind: 'list', title: 'Scheduled tasks', text: tasks.length ? undefined : 'No scheduled tasks in this project.', rows };
  },
});

const taskPage = (task: ScheduledTask, act: (action: 'run' | 'delete') => ReturnType<typeof runCommand>): PageSource =>
  page('scheduled task', () => ({
    kind: 'report',
    title: task.title,
    meta: task.enabled ? 'enabled' : 'disabled',
    facts: [
      { label: 'Schedule', value: formatSchedule(task) },
      ...(task.enabled ? [{ label: 'Next run', value: new Date(task.next_run_at).toLocaleString() }] : []),
      { label: 'Last run', value: task.last_status },
      { label: 'Policy', value: task.policy_preset },
    ],
    body: { text: task.run_prompt },
    rows: [
      { id: 'run', label: 'Run now', open: { verb: 'review', page: confirm({
        question: `Run "${task.title}" now?`,
        effect: 'It runs with its own permissions and can change files.',
        verb: 'Run',
        run: () => act('run'),
      }) } },
      { id: 'delete', label: 'Delete', danger: true, open: { verb: 'review', page: confirm({
        question: `Delete "${task.title}"?`,
        effect: 'It will not run again.',
        verb: 'Delete',
        run: () => act('delete'),
      }) } },
    ],
  }));
