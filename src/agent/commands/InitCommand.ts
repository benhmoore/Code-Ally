/**
 * InitCommand - Run setup wizard
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { open, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class InitCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/init',
    description: 'Run setup wizard',
    helpCategory: 'Core',
  };

  static {
    CommandRegistry.register(InitCommand.metadata);
  }

  readonly name = InitCommand.metadata.name;
  readonly description = InitCommand.metadata.description;

  async execute(
    _args: string[],
    _messages: Message[],
    _serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    return open({ kind: 'setup' });
  }
}
