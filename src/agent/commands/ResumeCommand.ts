/**
 * ResumeCommand - Resume a previous session
 *
 * Triggers the session selection UI to allow users to pick a session to resume.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, open, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';

export class ResumeCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/resume',
    description: 'Resume a previous session',
    helpCategory: 'Core',
    subcommands: [
      { name: '<session>', description: 'Resume specified session' },
    ],
  };

  static {
    CommandRegistry.register(ResumeCommand.metadata);
  }

  readonly name = ResumeCommand.metadata.name;
  readonly description = ResumeCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry
  ): Promise<CommandResult> {
    const sessionId = args.join(' ').trim();
    if (!sessionId) return open({ kind: 'sessions' });
    const manager = serviceRegistry.get('session_manager');
    if (!manager) return failure('Session storage is unavailable');
    return await manager.sessionExists(sessionId)
      ? { kind: 'resume', sessionId }
      : failure(`No session "${sessionId}". Use /resume to choose one.`);
  }
}
