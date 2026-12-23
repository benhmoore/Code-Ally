/**
 * FocusCommand - Set focus to a specific path or directory
 *
 * Restricts file operations to a specific directory or path.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class FocusCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/focus',
    description: 'Set focus to a specific path',
    helpCategory: 'Project',
    completion: { enterBehavior: 'insert', path: 'directory' },
    subcommands: [
      { name: '<path>', description: 'Set focus to directory' },
    ],
  };

  static {
    CommandRegistry.register(FocusCommand.metadata);
  }

  readonly name = FocusCommand.metadata.name;
  readonly description = FocusCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const focusManager = serviceRegistry.get('focus_manager');
    if (!focusManager) {
      return failure('Focus feature not available');
    }

    const path = args.join(' ').trim();

    if (!path) {
      const focused = focusManager.isFocused();

      if (focused) {
        const display = focusManager.getFocusDisplay();
        return report(
          `Currently focused on: ${display}\n\nUsage:\n  /focus <path>  - Set focus\n  /defocus       - Clear focus`
        );
      } else {
        return report('No focus is currently set.\n\nUsage: /focus <path>');
      }
    }

    const result = await focusManager.setFocus(path);
    return result.success ? notice(result.message) : failure(result.message);
  }
}
