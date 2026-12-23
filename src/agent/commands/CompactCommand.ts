/**
 * CompactCommand - Compact conversation context
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { done, failure, notice, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';

export class CompactCommand extends Command {
  override readonly scope = 'foreground-conversation' as const;
  static readonly metadata: CommandMetadata = {
    name: '/compact',
    description: 'Compact conversation context',
    helpCategory: 'Core',
    subcommands: [
      { name: '<instructions>', description: 'Custom compaction instructions' },
    ],
  };

  static {
    CommandRegistry.register(CompactCommand.metadata);
  }

  readonly name = CompactCommand.metadata.name;
  readonly description = CompactCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    _serviceRegistry: ServiceRegistry,
    context: CommandExecutionContext,
  ): Promise<CommandResult> {
    const { agent } = context.route;

    // Extract custom instructions if provided
    const customInstructions = args.join(' ').trim() || undefined;

    try {
      await agent.requestCompaction({
        customInstructions,
      });

      return done;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return notice('Compaction interrupted');
      return failure(`Error compacting conversation: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}
