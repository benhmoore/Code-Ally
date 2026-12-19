import { Command } from './Command.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType, type Message } from '@shared/index.js';
import { connections } from '@config/modelConnections.js';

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

  async execute(args: string[], _messages: Message[], registry: ServiceRegistry) {
    if (args.length && args.join(' ').trim() !== 'add') return this.createError('Usage: /connections [add]');
    if (!registry.get('activity_stream')) {
      const config = registry.get('config_manager')?.getConfig();
      if (!config) return this.createError('Configuration unavailable.');
      return this.createResponse(
        connections(config)
          .map(c => c.name + ' · ' + c.provider + (c.disabled ? ' · disabled' : ''))
          .join('\n')
      );
    }
    return this.emitActivityEvent(registry, ActivityEventType.CONNECTIONS_REQUEST, { add: args[0] === 'add' });
  }
}
