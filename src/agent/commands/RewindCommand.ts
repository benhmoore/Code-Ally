/**
 * RewindCommand - Rewind conversation to earlier point
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { open, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class RewindCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/rewind',
    description: 'Rewind conversation',
    helpCategory: 'Core',
  };

  static {
    CommandRegistry.register(RewindCommand.metadata);
  }

  readonly name = RewindCommand.metadata.name;
  readonly description = RewindCommand.metadata.description;

  async execute(
    _args: string[],
    _messages: Message[],
    _serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    return open({ kind: 'rewind' });
  }
}
