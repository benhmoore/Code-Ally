import { spawn } from 'node:child_process';
import {
  collectOutput, describeScheduler, formatLastRun, formatRunTime, formatSchedule, uninstallIdleScheduler,
} from '../../services/scheduledRuns.js';
import { ScheduledTaskManager, type ScheduledTask } from '../../services/ScheduledTaskManager.js';
import { SchedulerInstaller } from '../../services/SchedulerInstaller.js';
import { plural } from '../../utils/format.js';
import { generateShortId } from '../../utils/id.js';
import { UserError } from '../../utils/UserError.js';
import type { SchedulerRequest } from '../arguments.js';

/** How long a task has to close by itself before it is killed. */
const STOP_BUDGET_MS = 5000;

export async function runScheduler(request: SchedulerRequest): Promise<void> {
  const tasks = new ScheduledTaskManager();
  await tasks.initialize();
  const installer = new SchedulerInstaller();
  switch (request.action) {
    case 'install':
      console.log(describeScheduler(await installer.install()));
      break;
    case 'uninstall':
      console.log(describeScheduler(await installer.uninstall()));
      break;
    case 'status': {
      const enabled = (await tasks.listAll()).filter(task => task.enabled).length;
      console.log(`${describeScheduler(await installer.status())}\n${plural(enabled, 'enabled task')}`);
      break;
    }
    case 'list': {
      const listed = request.all ? await tasks.listAll() : await tasks.listCurrentProject();
      console.log(listed.length ? listed.map(describe).join('\n') : 'No scheduled tasks');
      break;
    }
    case 'tick':
      await runDueTasks(tasks);
      await uninstallIdleScheduler(tasks);
      break;
    case 'run': {
      const task = await tasks.findTask(request.taskId);
      if (!task) throw new UserError(`No scheduled task "${request.taskId}"`);
      process.exitCode = await runTask(tasks, task);
      await uninstallIdleScheduler(tasks);
    }
  }
}

const describe = (task: ScheduledTask): string => [
  `${task.id}  ${task.title}  ${task.enabled ? 'enabled' : 'disabled'}`, formatSchedule(task),
  `next ${formatRunTime(task, task.next_run_at)}`, `last ${formatLastRun(task)}`,
].join(', ');

const runDueTasks = (tasks: ScheduledTaskManager): Promise<void> => tasks.withGlobalLock(async () => {
  for (const { task, skipped, due, reason } of await tasks.getDueTasks()) {
    if (skipped) await tasks.markSkipped(task, reason || 'missed scheduled time');
    else if (due) await runTask(tasks, task);
  }
});

/** In a process of its own, with the permissions and the session of the task. Returns its exit code. */
async function runTask(tasks: ScheduledTaskManager, task: ScheduledTask): Promise<number> {
  const scriptPath = process.argv[1];
  if (!scriptPath) throw new Error('The Ally program to run the task with could not be found');
  const runId = `run-${Date.now()}-${generateShortId()}`;
  const startedAt = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
  const sessionId = `scheduled_${task.id}_${startedAt}`;
  await tasks.recordRunStart(task.id, runId, sessionId, task.project_dir);

  const child = spawn(process.execPath, [
    scriptPath, '--profile', task.profile, '--scheduled-task', task.id, '--once', task.run_prompt, '--session', sessionId,
  ], {
    cwd: task.project_dir,
    env: { ...process.env, ALLY_SCHEDULED_RUN_ID: runId },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const output = collectOutput([child.stdout, child.stderr]);

  /** The task can have started programs, which are stopped with it. */
  const signalTask = (signal: NodeJS.Signals) => {
    if (!child.pid || child.exitCode !== null) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch { /* It has ended already. */ }
  };
  let stoppedBy: NodeJS.Signals | undefined;
  const stop = (signal: NodeJS.Signals) => {
    stoppedBy = signal;
    signalTask('SIGTERM');
    setTimeout(signalTask, STOP_BUDGET_MS, 'SIGKILL').unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const exitCode = await new Promise<number | null>(resolve => {
    child.on('close', resolve);
    child.on('error', () => resolve(1));
  });
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);

  const summary = [output(), stoppedBy && `The scheduler stopped it after ${stoppedBy}`].filter(Boolean).join('\n\n');
  await tasks.recordRunFinish(task.id, task.project_dir, runId, {
    status: exitCode === 0 ? 'success' : 'error',
    sessionId,
    summary: summary || `(no output, exit code ${exitCode ?? 'unknown'})`,
    exitCode,
  });
  // Nor are the tasks started that would have come after it.
  if (stoppedBy) throw new UserError(`Stopped by ${stoppedBy}`);
  return exitCode ?? 1;
}
