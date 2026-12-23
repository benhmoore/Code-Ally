import { scheduleCommand } from '@agent/commands/ScheduleCommand.js';
import { SchedulerInstaller } from '@services/SchedulerInstaller.js';
import { formatLastRun, formatRunTime, formatSchedule } from '@services/scheduledRuns.js';
import { ActivityEventType } from '@shared/index.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { onActivity, runCommand, type SurfaceContext } from './context.js';

export const schedulesPage = ({ registry }: SurfaceContext): PageSource => ({
  subject: 'scheduled tasks',
  subscribe: onActivity(registry, ActivityEventType.SCHEDULED_TASKS_UPDATED),
  load: async () => {
    const manager = registry.get('scheduled_task_manager');
    if (!manager) throw new Error('Scheduled tasks are unavailable');
    const [tasks, scheduler] = await Promise.all([manager.listCurrentProject(), new SchedulerInstaller().status()]);
    const run = (action: string, id?: string) => runCommand(registry, scheduleCommand, action, { id }, 'root');
    const rows = tasks.map((task): Row => ({
      id: task.id, label: task.title, meta: [formatSchedule(task), !task.enabled && 'disabled'], detail: task.run_prompt,
      open: { verb: 'open', page: page('scheduled task', () => ({
        kind: 'report',
        title: task.title,
        meta: task.enabled ? 'enabled' : 'disabled',
        facts: [
          { label: 'Schedule', value: formatSchedule(task) },
          ...(task.enabled ? [{ label: 'Next run', value: formatRunTime(task, task.next_run_at) }] : []),
          { label: 'Last run', value: formatLastRun(task) },
          { label: 'Policy', value: task.policy_preset },
        ],
        body: { text: task.run_prompt },
        rows: [
          { id: 'run', label: 'Run now…', run: { label: 'review', run: () => run('run', task.id) } },
          { id: 'remove', label: 'Remove…', danger: true, run: { label: 'review', run: () => run('remove', task.id) } },
        ],
      })) },
    }));
    const actions: Row[] = tasks.length ? [{ id: 'all', label: 'Remove all scheduled tasks…', danger: true, run: { label: 'review', run: () => run('clear') } }] : [];
    actions.push(
      { id: 'status', label: 'Scheduler status', run: { label: 'show', run: () => runCommand(registry, scheduleCommand, 'status') } },
      { id: 'install', label: 'Install the scheduler…', run: { label: 'review', run: () => run('install') } },
      { id: 'uninstall', label: 'Uninstall the scheduler…', danger: true,
        unavailable: scheduler.installed ? undefined : 'not installed', run: { label: 'review', run: () => run('uninstall') } },
    );
    return { kind: 'list', title: 'Scheduled tasks', empty: 'No scheduled tasks in this project.', rows, actions };
  },
});
