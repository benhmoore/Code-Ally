/**
 * HelpCommand - Show help information
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, open, report, type CommandResult } from './CommandResult.js';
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
    _services: ServiceRegistry,
    context: CommandExecutionContext
  ): Promise<CommandResult> {
    const topic = args.join(' ').trim();
    if (!topic && context.interactive) {
      return open({ kind: 'help' });
    }
    const sections = this.registry.searchHelp(topic, context.route.kind === 'child');
    if (!sections.length) return failure('No help found for "' + topic + '". Try /help.');
    return report(sections.map(section => [
      '**' + section.name + '**',
      ...section.entries.map(entry => '`' + entry.usage + '`  ' + entry.description),
    ].join('\n')).join('\n\n'));
  }
}
