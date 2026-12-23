/**
 * UndoCommand - Undo recent file operations
 *
 * Shows an interactive file list UI for selecting operations to undo.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, open, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class UndoCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/undo',
    description: 'Undo file operations',
    helpCategory: 'Core',
  };

  static {
    CommandRegistry.register(UndoCommand.metadata);
  }

  readonly name = UndoCommand.metadata.name;
  readonly description = UndoCommand.metadata.description;

  async execute(
    _args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    if (!serviceRegistry.get('patch_manager')) return failure('File changes are not tracked in this session');
    return open({ kind: 'undo' });
  }
}
