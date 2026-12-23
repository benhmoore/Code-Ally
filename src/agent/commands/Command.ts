/** Base of every slash command. */

import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ServiceMap, ServiceName } from '@services/ServiceMap.js';
import type { Confirmation } from '@ui/pages/page.js';
import { failure, nextFrom, type CommandResult } from './CommandResult.js';
import type { CommandExecutionContext, CommandScope } from './types.js';

export abstract class Command {
  /**
   * Default-deny conversation scope. Commands are primary-only unless they
   * explicitly opt into application-wide or foreground-conversation behavior.
   */
  readonly scope: CommandScope = 'primary-conversation';
  /**
   * Command name (e.g., "/undo")
   */
  abstract readonly name: string;

  /**
   * Command description for help text
   */
  abstract readonly description: string;

  /**
   * Execute the command
   *
   * @param args - Command arguments (split by spaces)
   * @param messages - Current conversation messages
   * @param serviceRegistry - Access to application services
   */
  abstract execute(
    args: string[],
    messages: Message[],
    serviceRegistry: ServiceRegistry,
    context: CommandExecutionContext,
  ): Promise<CommandResult>;

  /**
   * Ask before an action that is hard to reverse. Call it once the arguments
   * are known to be valid. Without someone to ask, the caller has decided.
   */
  protected async askFirst(
    context: Pick<CommandExecutionContext, 'interactive'> | undefined,
    question: Omit<Confirmation, 'run'>,
    action: () => Promise<CommandResult>,
  ): Promise<CommandResult> {
    if (!context?.interactive) return action();
    return { kind: 'confirm', confirmation: { ...question, run: async () => nextFrom(await action(), 'close') } };
  }

  /** A service, or the error to return when it is missing: `if ('kind' in service) return service;` */
  protected getRequiredService<K extends ServiceName>(
    serviceRegistry: ServiceRegistry,
    serviceName: K,
    featureName: string
  ): NonNullable<ServiceMap[K]> | CommandResult {
    return serviceRegistry.get(serviceName) as NonNullable<ServiceMap[K]> | null ?? failure(`${featureName} not available`);
  }
}
