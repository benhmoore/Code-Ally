/**
 * HelpCommand - Show help information
 */

import { Command } from './Command.js';
import { ActivityEventType, type Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata, CommandExecutionContext } from './types.js';

export class HelpCommand extends Command {
  override readonly scope = 'application' as const;
  static readonly metadata: CommandMetadata = {
    name: '/help',
    description: 'Browse and search commands',
    helpCategory: 'Core',
    subcommands: [
      { name: '[topic]', description: 'Filter help by topic' },
    ],
  };

  static {
    CommandRegistry.register(HelpCommand.metadata);
  }

  readonly name = HelpCommand.metadata.name;
  readonly description = HelpCommand.metadata.description;

  constructor(private readonly registry = CommandRegistry) {
    super();
  }

  async execute(
    args: string[],
    _messages: Message[],
    services: ServiceRegistry,
    context: CommandExecutionContext
  ): Promise<CommandResult> {
    const topic = args.join(' ').trim();
    if (!topic && context.interactive && services.get('activity_stream')) {
      return this.emitActivityEvent(services, ActivityEventType.COMMAND_MENU_REQUEST, { menu: 'help' });
    }
    const sections = this.registry.searchHelp(topic, context.route.kind === 'child');
    if (!sections.length) return this.createError('No help found for "' + topic + '". Try /help.');
    return this.createResponse(sections.map(section => [
      '**' + section.name + '**',
      ...section.entries.map(entry => '`' + entry.usage + '`  ' + entry.description),
    ].join('\n')).join('\n\n'));
  }
}
