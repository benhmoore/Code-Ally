/** What the user, Ally and the command line all do with scheduled tasks, in the same words. */
import { spawn } from 'node:child_process';
import { homePath } from '../utils/pathUtils.js';
import { formatError } from '../utils/errorUtils.js';
import { formatDateTime } from '../utils/time.js';
import type { ScheduledTask, ScheduledTaskManager } from './ScheduledTaskManager.js';
import { SchedulerInstaller, type SchedulerInstallStatus } from './SchedulerInstaller.js';

const MAX_OUTPUT_CHARS = 80_000;

export function formatSchedule({ schedule }: ScheduledTask): string {
  if (schedule.type === 'daily') return `daily ${schedule.time} ${schedule.timezone}`;
  return `once ${formatDateTime(schedule.run_at, schedule.timezone)}`;
}

/** A moment of a task, on the clock its schedule is written for. */
export const formatRunTime = ({ schedule }: ScheduledTask, at: string | number): string => formatDateTime(at, schedule.timezone);

export function formatLastRun(task: ScheduledTask): string {
  const status = task.last_status.replaceAll('_', ' ');
  return task.last_run_at ? `${status} ${formatRunTime(task, task.last_run_at)}` : status;
}

export function describeScheduledTasks(tasks: ScheduledTask[]): string {
  return [`**Scheduled tasks** (${tasks.length})`, ...tasks.map(task => [
    `**${task.title}**`,
    `ID: \`${task.id}\``,
    `State: ${task.enabled ? 'enabled' : 'disabled'}`,
    `Schedule: ${formatSchedule(task)}`,
    `Next: ${formatRunTime(task, task.next_run_at)}`,
    `Last: ${formatLastRun(task)}`,
  ].join('\n'))].join('\n\n');
}

export const describeScheduler = ({ installed, platform, detail }: SchedulerInstallStatus): string =>
  `Scheduler ${installed ? 'installed' : 'not installed'} (${platform}): ${homePath(detail)}`;

/** The scheduler wakes up every minute, which is for nothing once no project has a task for it. Returns what was done, if anything. */
export async function uninstallIdleScheduler(manager: ScheduledTaskManager): Promise<string | undefined> {
  if (await manager.countEnabledAll() !== 0) return undefined;
  try {
    const { platform, detail } = await new SchedulerInstaller().uninstall();
    return `Scheduler uninstalled, as no task is left (${platform}): ${homePath(detail)}`;
  } catch (error) {
    return `Scheduler could not be uninstalled: ${formatError(error)}`;
  }
}

/** Keep the end of what a program prints. */
export function collectOutput(streams: readonly (NodeJS.ReadableStream | null)[]): () => string {
  const texts = streams.map(() => '');
  streams.forEach((stream, index) => stream?.on('data', (chunk: Buffer | string) => {
    texts[index] = (texts[index] + chunk.toString()).slice(-MAX_OUTPUT_CHARS);
  }));
  return () => texts.map(text => text.trim()).filter(Boolean).join('\n\n');
}

/** Run a task the way the scheduler does: in a process, session and with permissions of its own. */
export async function runScheduledTaskNow(taskId: string): Promise<{ exitCode: number | null; output: string }> {
  const scriptPath = process.argv[1];
  if (!scriptPath) throw new Error('The Ally program to run it with could not be found');
  const child = spawn(process.execPath, [scriptPath, 'scheduler', 'run', taskId], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = collectOutput([child.stdout, child.stderr]);
  const exitCode = await new Promise<number | null>(resolve => {
    child.on('close', resolve);
    child.on('error', () => resolve(1));
  });
  return { exitCode, output: output() };
}
