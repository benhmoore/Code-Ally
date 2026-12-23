/**
 * ScheduleCommand - Inspect and manage durable scheduled tasks
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, open, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata, Interaction } from './types.js';
import type { ScheduledTaskManager, ScheduledTask } from '@services/ScheduledTaskManager.js';
import { SchedulerInstaller } from '@services/SchedulerInstaller.js';
import { spawn } from 'child_process';
import { plural } from '@ui/theme/format.js';

const SCHEDULED_SESSION_HINT =
  'No active scheduled tasks. Completed one-off runs are saved in session history as `scheduled_<task-id>_<timestamp>` sessions.';

function renderTasks(tasks: ScheduledTask[]): string {
  if (tasks.length === 0) return SCHEDULED_SESSION_HINT;
  return `**Scheduled Tasks** (${tasks.length})\n\n${tasks.map(renderTask).join('\n\n')}`;
}

function renderTask(task: ScheduledTask): string {
  const state = task.enabled ? 'enabled' : 'disabled';
  return [
    `**${task.title}**`,
    `ID: \`${task.id}\``,
    `State: ${state}`,
    `Schedule: ${formatSchedule(task)}`,
    `Next: ${new Date(task.next_run_at).toLocaleString()}`,
    `Last: ${formatLastRun(task)}`,
  ].join('\n');
}

export function formatLastRun(task: ScheduledTask): string {
  const status = task.last_status.replaceAll('_', ' ');
  return task.last_run_at ? `${status} ${new Date(task.last_run_at).toLocaleString()}` : status;
}

export function formatSchedule(task: ScheduledTask): string {
  if (task.schedule.type === 'once') {
    return `once ${formatInstantInTimeZone(task.schedule.run_at, task.schedule.timezone)}`;
  }
  return `daily ${task.schedule.time} ${task.schedule.timezone}`;
}

function formatInstantInTimeZone(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));
}

async function uninstallSchedulerIfIdle(manager: ScheduledTaskManager): Promise<string> {
  if (await manager.countEnabledAll() !== 0) return '';
  try {
    const status = await new SchedulerInstaller().uninstall();
    return `\nScheduler cleanup: uninstalled (${status.platform}) ${status.detail}`;
  } catch (error) {
    return `\nScheduler cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function appendBounded(buffer: string, chunk: Buffer | string, maxChars: number = 80_000): string {
  const next = buffer + chunk.toString();
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

async function runViaSchedulerCli(taskId: string): Promise<{ exitCode: number | null; output: string }> {
  const scriptPath = process.argv[1];
  if (!scriptPath) throw new Error('Unable to resolve Code Ally entrypoint');
  const child = spawn(process.execPath, [scriptPath, 'scheduler', 'run', taskId], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => { stdout = appendBounded(stdout, chunk); });
  child.stderr?.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', () => resolve(1));
  });
  return { exitCode, output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n\n') };
}

export class ScheduleCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/schedule',
    description: 'Manage scheduled tasks',
    helpCategory: 'Tasks',
    subcommands: [
      { name: 'list', description: 'List scheduled tasks' },
      { name: 'status', description: 'Show scheduler install status' },
      { name: 'install', destructive: true, description: 'Install the OS scheduler tick job' },
      { name: 'uninstall', destructive: true, description: 'Uninstall the OS scheduler tick job' },
      { name: 'run', destructive: true, description: 'Run a scheduled task now', args: '<id>' },
      { name: 'delete', destructive: true, aliases: ['remove'], description: 'Delete a scheduled task', args: '<id>' },
      { name: 'delete-all', destructive: true, aliases: ['remove-all', 'clear'], description: 'Delete all scheduled tasks for this project' },
    ],
  };

  static {
    CommandRegistry.register(ScheduleCommand.metadata);
  }

  readonly name = ScheduleCommand.metadata.name;
  readonly description = ScheduleCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: Interaction,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'schedules' });
    }
    const manager = this.getRequiredService(serviceRegistry, 'scheduled_task_manager', 'Scheduled tasks');
    if ('kind' in manager) return manager;

    const subcommand = (args[0] || 'list').toLowerCase();
    const acceptsId = ['run', 'delete', 'remove'].includes(subcommand);
    if (args.length > (acceptsId ? 2 : 1)) return failure('Unexpected arguments. Use /help schedule.');
    switch (subcommand) {
      case 'list':
        return report(renderTasks(await manager.listCurrentProject()));
      case 'status':
        return this.handleStatus(manager);
      case 'install':
        return this.askFirst(context, {
          question: 'Install the scheduler?',
          effect: 'The operating system will run scheduled tasks when Ally is closed.',
          verb: 'Install',
        }, () => this.handleInstall());
      case 'uninstall':
        return this.askFirst(context, {
          question: 'Uninstall the scheduler?',
          effect: 'Scheduled tasks stop running in every project. They stay saved.',
          verb: 'Uninstall',
        }, () => this.handleUninstall());
      case 'run':
        return this.handleRun(manager, args[1], context);
      case 'delete':
      case 'remove':
        return this.handleDelete(manager, args[1], context);
      case 'delete-all':
      case 'remove-all':
      case 'clear':
        return this.handleDeleteAll(manager, context);
      default:
        return failure(`Unknown schedule subcommand: ${subcommand}`);
    }
  }

  private async handleStatus(manager: ScheduledTaskManager): Promise<CommandResult> {
    const status = await new SchedulerInstaller().status();
    const enabled = (await manager.listCurrentProject()).filter((task) => task.enabled).length;
    return report(
      `Scheduler ${status.installed ? 'installed' : 'not installed'} (${status.platform}): ${status.detail}\n` +
      `${plural(enabled, 'enabled scheduled task')} in this project.`
    );
  }

  private async handleInstall(): Promise<CommandResult> {
    const status = await new SchedulerInstaller().install();
    return report(`Scheduler ${status.installed ? 'installed' : 'not installed'} (${status.platform}): ${status.detail}`);
  }

  private async handleUninstall(): Promise<CommandResult> {
    const status = await new SchedulerInstaller().uninstall();
    return report(`Scheduler uninstalled (${status.platform}): ${status.detail}`);
  }

  private async handleRun(manager: ScheduledTaskManager, taskId?: string, context?: Interaction): Promise<CommandResult> {
    if (!taskId) return failure('Usage: /schedule run <id>');
    const task = (await manager.listCurrentProject()).find(({ id }) => id === taskId);
    if (!task) return failure(`Scheduled task not found: ${taskId}`);
    return this.askFirst(context, {
      question: `Run "${task.title}" now?`,
      effect: 'It runs with its own permissions and can change files.',
      verb: 'Run',
      details: { text: task.run_prompt },
    }, () => this.runNow(manager, taskId));
  }

  private async runNow(manager: ScheduledTaskManager, taskId: string): Promise<CommandResult> {
    const result = await runViaSchedulerCli(taskId);
    const cleanupMessage = await uninstallSchedulerIfIdle(manager);
    return report(
      `Scheduled task ${taskId} finished with exit code ${result.exitCode ?? 'unknown'}${cleanupMessage}.\n${result.output || '(no output)'}`
    );
  }

  private async handleDelete(manager: ScheduledTaskManager, taskId?: string, context?: Interaction): Promise<CommandResult> {
    if (!taskId) return failure('Usage: /schedule delete <id>');
    const task = (await manager.listCurrentProject()).find(({ id }) => id === taskId);
    if (!task) return failure(`Scheduled task not found: ${taskId}`);
    return this.askFirst(context, {
      question: `Delete "${task.title}"?`,
      effect: 'It will not run again.',
      verb: 'Delete',
      details: { text: `${formatSchedule(task)}\n\n${task.run_prompt}` },
    }, () => this.delete(manager, taskId));
  }

  private async delete(manager: ScheduledTaskManager, taskId: string): Promise<CommandResult> {
    const removed = await manager.delete(taskId);
    const cleanupMessage = removed ? await uninstallSchedulerIfIdle(manager) : '';
    return removed
      ? report(`Deleted scheduled task ${taskId}${cleanupMessage}`)
      : failure(`Scheduled task not found: ${taskId}`);
  }

  private async handleDeleteAll(manager: ScheduledTaskManager, context?: Interaction): Promise<CommandResult> {
    const tasks = await manager.listCurrentProject();
    if (!tasks.length) return failure('This project has no scheduled tasks');
    return this.askFirst(context, {
      question: `Delete ${plural(tasks.length, 'scheduled task')}?`,
      effect: 'They will no longer run in this project.',
      verb: 'Delete',
      details: { text: tasks.map(task => task.title).join('\n') },
    }, () => this.deleteAll(manager));
  }

  private async deleteAll(manager: ScheduledTaskManager): Promise<CommandResult> {
    const count = await manager.deleteAllCurrentProject();
    const cleanupMessage = await uninstallSchedulerIfIdle(manager);
    return report(`Deleted ${plural(count, 'scheduled task')} from this project.${cleanupMessage}`);
  }
}
