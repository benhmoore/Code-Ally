/**
 * RemoveDirCommand - Remove an additional working directory
 *
 * Removes a directory from the additional directories list, restricting Ally's scope.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { createDirectoryRemovedReminder } from '@utils/messageUtils.js';

export class RemoveDirCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/remove-dir',
    description: 'Remove an additional working directory',
    helpCategory: 'Project',
    completion: { enterBehavior: 'insert' },
    subcommands: [
      { name: '<path>', description: 'Path to directory to remove' },
    ],
  };

  static {
    CommandRegistry.register(RemoveDirCommand.metadata);
  }

  readonly name = RemoveDirCommand.metadata.name;
  readonly description = RemoveDirCommand.metadata.description;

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
      const displayPaths = additionalDirsManager.getDisplayPaths();
      let message = 'Usage: /remove-dir <path>\n\n';

      if (displayPaths.length === 0) {
        message += 'No additional directories configured.';
      } else {
        message += 'Current additional directories:\n';
        displayPaths.forEach(dir => {
          message += `  ${dir}\n`;
        });
      }

      return report(message.trimEnd());
    }

    const result = additionalDirsManager.removeDirectory(path);

    if (result.success && result.path) context.route.agent.addMessage(createDirectoryRemovedReminder(result.path));
    return result.success ? notice(result.message) : failure(result.message);
  }
}
