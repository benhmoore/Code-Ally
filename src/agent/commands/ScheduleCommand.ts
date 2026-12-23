import { describeScheduledTasks, describeScheduler, formatSchedule, runScheduledTaskNow, uninstallIdleScheduler } from '@services/scheduledRuns.js';
import type { ScheduledTask, ScheduledTaskManager } from '@services/ScheduledTaskManager.js';
import { SchedulerInstaller } from '@services/SchedulerInstaller.js';
import { plural } from '@ui/theme/format.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const tasksOf = (context: CommandContext) => service(context, 'scheduled_task_manager', 'The list of scheduled tasks');
const ID = { name: 'id', complete: 'scheduled-task' } as const;

/** Do something with a task of this project, which has to be there. */
async function withTask(context: CommandContext, id: string, then: (task: ScheduledTask, manager: ScheduledTaskManager) => CommandResult): Promise<CommandResult> {
  const manager = tasksOf(context);
  const task = (await manager.listCurrentProject()).find(task => task.id === id);
  return task ? then(task, manager) : failure(`No scheduled task "${id}". Use /schedule to see them.`);
}

/** Removing the last task also takes the scheduler away, which is worth more than a notice. */
async function removed(what: string, manager: ScheduledTaskManager): Promise<CommandResult> {
  const cleanup = await uninstallIdleScheduler(manager);
  return cleanup ? report(`Removed ${what}\n\n${cleanup}`) : notice(`Removed ${what}`);
}

export const scheduleCommand: CommandSpec = {
  name: 'schedule',
  description: 'See and manage scheduled tasks',
  category: 'Tasks',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'schedules' }) }),
    action({
      name: 'list',
      description: 'List the scheduled tasks',
      async run(_, context) {
        const tasks = await tasksOf(context).listCurrentProject();
        return report(tasks.length ? describeScheduledTasks(tasks) : 'No scheduled tasks in this project. What earlier ones did is in their sessions: /resume');
      },
    }),
    action({
      name: 'run',
      description: 'Run a scheduled task now',
      args: [ID],
      run: ({ id }, context) => withTask(context, id, (task, manager) => ask({
        question: `Run "${task.title}" now?`,
        effect: 'It runs with its own permissions and can change files.',
        verb: 'Run',
        details: { text: task.run_prompt },
      }, async () => {
        const { exitCode, output } = await runScheduledTaskNow(id);
        const cleanup = await uninstallIdleScheduler(manager);
        return report([
          `"${task.title}" ${exitCode === 0 ? 'finished' : `failed with exit code ${exitCode ?? 'unknown'}`}`,
          output || 'It printed nothing.',
          cleanup,
        ].filter(Boolean).join('\n\n'));
      })),
    }),
    action({
      name: 'remove',
      description: 'Remove a scheduled task',
      args: [ID],
      run: ({ id }, context) => withTask(context, id, (task, manager) => ask({
        question: `Remove "${task.title}"?`,
        effect: 'It will not run again.',
        verb: 'Remove',
        details: { text: `${formatSchedule(task)}\n\n${task.run_prompt}` },
      }, async () => await manager.delete(id) ? removed(`"${task.title}"`, manager) : failure('It was removed already'))),
    }),
    action({
      name: 'clear',
      description: 'Remove all scheduled tasks of this project',
      async run(_, context) {
        const manager = tasksOf(context);
        const tasks = await manager.listCurrentProject();
        if (!tasks.length) return notice('This project has no scheduled tasks');
        return ask({
          question: `Remove ${plural(tasks.length, 'scheduled task')}?`,
          effect: 'They will no longer run in this project.',
          verb: 'Remove',
          details: { text: tasks.map(({ title }) => title).join('\n') },
        }, async () => removed(plural(await manager.deleteAllCurrentProject(), 'scheduled task'), manager));
      },
    }),
    action({
      name: 'status',
      description: 'See whether the scheduler is installed',
      async run(_, context) {
        const enabled = (await tasksOf(context).listCurrentProject()).filter(task => task.enabled).length;
        return report(`${describeScheduler(await new SchedulerInstaller().status())}\n\n${plural(enabled, 'enabled scheduled task')} in this project`);
      },
    }),
    action({
      name: 'install',
      description: 'Install the scheduler of this computer',
      run: () => ask({
        question: 'Install the scheduler?',
        effect: 'The operating system will run scheduled tasks when Ally is closed.',
        verb: 'Install',
      }, async () => report(describeScheduler(await new SchedulerInstaller().install()))),
    }),
    action({
      name: 'uninstall',
      description: 'Uninstall the scheduler of this computer',
      run: () => ask({
        question: 'Uninstall the scheduler?',
        effect: 'Scheduled tasks stop running in every project. They stay saved.',
        verb: 'Uninstall',
      }, async () => report(describeScheduler(await new SchedulerInstaller().uninstall()))),
    }),
  ],
};
