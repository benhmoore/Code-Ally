/**
 * TaskCommand - Manage background bash processes
 *
 * Provides commands to list and kill background processes started with
 * bash(run_in_background=true).
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { formatDuration } from '../../ui/utils/timeUtils.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';

export class TaskCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/task',
    description: 'Manage background tasks',
    helpCategory: 'Tasks',
    subcommands: [
      { name: 'list', description: 'List background tasks' },
      { name: 'kill', destructive: true, description: 'Kill a task', args: '<id>' },
    ],
  };

  static {
    CommandRegistry.register(TaskCommand.metadata);
  }

  readonly name = TaskCommand.metadata.name;
  readonly description = TaskCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'processes' });
    }
    const argString = args.join(' ').trim();

    // No args → show usage
    if (!argString) {
      return this.showHelp();
    }

    const parts = argString.split(/\s+/);
    const subcommand = parts[0];

    if (!subcommand) {
      return this.showHelp();
    }

    switch (subcommand.toLowerCase()) {
      case 'list':
        return this.handleList(serviceRegistry);

      case 'kill':
        return this.handleKill(parts.slice(1), serviceRegistry, context);

      default:
        return failure(`Unknown task subcommand: ${subcommand}. Use /help task.`);
    }
  }

  private showHelp(): CommandResult {
    const meta = TaskCommand.metadata;
    const lines = meta.subcommands!.map(sub => {
      const cmd = sub.args
        ? `${meta.name} ${sub.name} ${sub.args}`
        : `${meta.name} ${sub.name}`;
      return `\`${cmd}\`  ${sub.description}`;
    });

    return report(`**${meta.helpCategory}**
${lines.join('\n')}

**Examples**
\`/task list\`
\`/task kill shell-1234567890-abc123\``);
  }

  /**
   * Handle /task list - List all running background processes
   */
  private async handleList(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const processManager = serviceRegistry.get('bash_process_manager');

    if (!processManager) {
      return failure('Background process manager not available');
    }

    const allProcesses = processManager.listProcesses();
    const runningProcesses = allProcesses.filter(p => p.status === 'running');

    if (runningProcesses.length === 0) {
      return report('No background processes running.');
    }

    let output = `**Background Processes** (${runningProcesses.length} running)\n\n`;
    const now = Date.now();
    for (const proc of runningProcesses) {
      const elapsed = formatDuration(now - proc.startTime);
      output += proc.command.replace(/\s+/g, ' ') + '\n';
      output += 'PID ' + proc.pid + ' · ' + elapsed + ' · /task kill ' + proc.id + '\n\n';
    }

    return report(output);
  }

  /**
   * Handle /task kill - Kill a background process
   */
  private async handleKill(
    args: string[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    const processManager = serviceRegistry.get('bash_process_manager');

    if (!processManager) {
      return failure('Background process manager not available');
    }

    if (args.length === 0) {
      return failure('Shell ID required. Usage: /task kill <shell_id>\n\nUse /task list to see running processes.');
    }

    if (args.length !== 1) return failure('Usage: /task kill <id>');
    const shellId = args[0]!; // Safe: args.length checked above

    // Get process info before killing
    const processInfo = processManager.getProcess(shellId);

    if (!processInfo) {
      return failure(`Background process ${shellId} not found.\n\nUse /task list to see running processes.`);
    }

    // Check if already exited
    if (processInfo.status === 'exited') {
      const outcome = processInfo.exitSignal ?? processInfo.exitCode ?? 'unknown';
      return failure(
        `Process ${shellId} already exited (${outcome}).\n\n` +
        `Use bash-output(shell_id="${shellId}") to read final output.`
      );
    }
    if (processInfo.status === 'stopping') {
      return failure(
        `Process ${shellId} is already stopping (${processInfo.terminationSignal ?? 'signal sent'}).`
      );
    }

    return this.askFirst(context, {
      question: 'Stop this command?',
      effect: 'It is asked to end, and what it has not saved is lost.',
      verb: 'Stop',
      details: { text: processInfo.command },
    }, async () => processManager.killProcess(shellId, 'SIGTERM')
      ? notice(`Stop requested for ${shellId}`)
      : failure(`Failed to kill process ${shellId}`));
  }
}
