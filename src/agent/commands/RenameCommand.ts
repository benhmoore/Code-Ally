/**
 * RenameCommand - Manually rename the current conversation
 *
 * Allows users to set a custom title for the current session.
 * When set manually, auto-regeneration is disabled to preserve the user's choice.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, type CommandResult } from './CommandResult.js';
import { setTerminalTitle } from '../../utils/terminal.js';
import { logger } from '@services/Logger.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class RenameCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/rename',
    description: 'Rename the current conversation',
    helpCategory: 'Core',
    completion: { enterBehavior: 'insert' },
    subcommands: [
      { name: '<title>', description: 'New title for this conversation' },
    ],
  };

  static {
    CommandRegistry.register(RenameCommand.metadata);
  }

  readonly name = RenameCommand.metadata.name;
  readonly description = RenameCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const newTitle = args.join(' ').trim();

    if (!newTitle) {
      return failure('Usage: /rename <title>');
    }

    const sessionManager = serviceRegistry.get('session_manager');
    if (!sessionManager) {
      return failure('Session manager not available');
    }

    const currentSession = sessionManager.getCurrentSession();
    if (!currentSession) {
      return failure('No active session');
    }

    try {
      // Update title and set userSetTitle flag to disable auto-regeneration
      const success = await sessionManager.updateMetadata(currentSession, {
        title: newTitle,
        userSetTitle: true,
        lastTitleGeneratedAt: Date.now(),
      });

      if (!success) {
        return failure('Failed to update session title');
      }

      // Update terminal title to reflect the change
      setTerminalTitle(newTitle);

      logger.debug('[RENAME_CMD]', `Renamed session to: "${newTitle}"`);

      return notice(`Renamed to: ${newTitle}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('[RENAME_CMD]', 'Failed to rename session:', errorMessage);
      return failure(`Failed to rename: ${errorMessage}`);
    }
  }
}
