/**
 * DefocusCommand - Clear current focus
 *
 * Removes any active directory focus restrictions.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class DefocusCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/defocus',
    description: 'Clear current focus',
    helpCategory: 'Project',
  };

  static {
    CommandRegistry.register(DefocusCommand.metadata);
  }

  readonly name = DefocusCommand.metadata.name;
  readonly description = DefocusCommand.metadata.description;

  async execute(
    _args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const focusManager = serviceRegistry.get('focus_manager');
    if (!focusManager) {
      return failure('Focus feature not available');
    }

    const result = focusManager.clearFocus();
    return result.success ? notice(result.message) : failure(result.message);
  }
}
