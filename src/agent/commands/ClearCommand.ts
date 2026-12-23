/**
 * ClearCommand - Clear conversation history
 *
 * Removes all messages from the conversation except the system message,
 * clears the UI view completely, and updates the token manager accordingly.
 */

import { Command } from './Command.js';
import { ActivityEventType } from '@shared/index.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { done, failure, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';

export class ClearCommand extends Command {
  override readonly scope = 'foreground-conversation' as const;
  static readonly metadata: CommandMetadata = {
    name: '/clear',
    destructive: true,
    description: 'Clear conversation history',
    helpCategory: 'Core',
  };

  static {
    CommandRegistry.register(ClearCommand.metadata);
  }

  readonly name = ClearCommand.metadata.name;
  readonly description = ClearCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (args.length) return failure('Usage: /clear');
    return this.askFirst(context, {
      question: 'Clear this conversation?',
      effect: 'Its saved history is deleted for good.',
      verb: 'Clear',
    }, () => this.clear(serviceRegistry, context));
  }

  private async clear(serviceRegistry: ServiceRegistry, { route }: CommandExecutionContext): Promise<CommandResult> {
    const { agent, activityStream, kind } = route;

    // The agent owns both the in-memory reset and its durable replacement. The
    // command must not emit a clear event until both have succeeded.
    await agent.clearConversation();
    // The plan went with the conversation, and nothing else would end the mode.
    if (kind === 'primary') serviceRegistry.get('plan_mode_manager')?.reset();

    // Emit event to reset the UI view completely
    activityStream.emit({
      id: `clear-${Date.now()}`,
      type: ActivityEventType.CONVERSATION_CLEAR,
      timestamp: Date.now(),
      data: {},
    });

    return done;
  }
}
