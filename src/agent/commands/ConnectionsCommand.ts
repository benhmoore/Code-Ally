import { Command } from './Command.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { Message } from '@shared/index.js';
import { connections } from '@config/modelConnections.js';
import { failure, open, report, type CommandResult } from './CommandResult.js';

export class ConnectionsCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/connections',
    description: 'Manage model endpoints and fallback order',
    helpCategory: 'Core',
    subcommands: [{ name: 'add', description: 'Add a model connection' }],
  };
  static {
    CommandRegistry.register(ConnectionsCommand.metadata);
  }
  readonly name = ConnectionsCommand.metadata.name;
  readonly description = ConnectionsCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    registry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (args.length && args.join(' ').trim() !== 'add') return failure('Usage: /connections [add]');
    if (context?.interactive) return open({ kind: 'connections', add: args[0] === 'add' });
    const config = registry.get('config_manager')?.getConfig();
    if (!config) return failure('Configuration unavailable.');
    return report(
      connections(config)
        .map(c => c.name + ' · ' + c.provider + (c.disabled ? ' · disabled' : ''))
        .join('\n')
    );
  }
}
