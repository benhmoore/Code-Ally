/**
 * AddDirCommand - Add an additional working directory
 *
 * Adds a new directory to extend Ally's accessible scope beyond the current working directory.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { createDirectoryAddedReminder } from '@utils/messageUtils.js';

export class AddDirCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/add-dir',
    description: 'Add an additional working directory',
    helpCategory: 'Project',
    completion: { enterBehavior: 'insert', path: 'directory' },
    subcommands: [
      { name: '<path>', description: 'Path to directory to add' },
    ],
  };

  static {
    CommandRegistry.register(AddDirCommand.metadata);
  }

  readonly name = AddDirCommand.metadata.name;
  readonly description = AddDirCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context: CommandExecutionContext,
  ): Promise<CommandResult> {
    const additionalDirsManager = serviceRegistry.get('additional_dirs_manager');
    if (!additionalDirsManager) {
      return failure('Additional directories feature not available');
    }

    const path = args.join(' ').trim();

    if (!path) {
      return report('Usage: /add-dir <path>\n\nAdd a directory to extend accessible scope.');
    }

    const result = await additionalDirsManager.addDirectory(path);

    // The path is only given when Ally can now reach more than before.
    if (result.success && result.path) context.route.agent.addMessage(createDirectoryAddedReminder(result.path));
    return result.success ? notice(result.message) : failure(result.message);
  }
}
