import { formatLastRun, formatSchedule, ScheduleCommand } from '@agent/commands/ScheduleCommand.js';
import { ActivityEventType } from '@shared/index.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { onActivity, runCommand, type SurfaceContext } from './context.js';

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
      open: { verb: 'open', page: page('scheduled task', () => ({
        kind: 'report',
        title: task.title,
        meta: task.enabled ? 'enabled' : 'disabled',
        facts: [
          { label: 'Schedule', value: formatSchedule(task) },
          ...(task.enabled ? [{ label: 'Next run', value: new Date(task.next_run_at).toLocaleString() }] : []),
          { label: 'Last run', value: formatLastRun(task) },
          { label: 'Policy', value: task.policy_preset },
        ],
        body: { text: task.run_prompt },
        rows: [
          { id: 'run', label: 'Run now…', run: { label: 'review', run: () => run(['run', task.id], 'root') } },
          { id: 'delete', label: 'Delete…', danger: true, run: { label: 'review', run: () => run(['delete', task.id], 'root') } },
        ],
      })) },
    }));
    if (tasks.length) rows.push({ id: 'all', label: 'Delete all scheduled tasks…', danger: true, run: { label: 'review', run: () => run(['delete-all'], 'root') } });
    rows.push(
      { id: 'status', label: 'Scheduler status', run: { label: 'show', run: () => run(['status']) } },
      { id: 'install', label: 'Install the scheduler…', run: { label: 'review', run: () => run(['install'], 'root') } },
      { id: 'uninstall', label: 'Uninstall the scheduler…', danger: true, run: { label: 'review', run: () => run(['uninstall'], 'root') } },
    );
    return { kind: 'list', title: 'Scheduled tasks', text: tasks.length ? undefined : 'No scheduled tasks in this project.', rows };
  },
});
