import type { ConversationRoute } from '@services/ConversationRoute.js';
import { ActivityStream } from '@services/ActivityStream.js';
import type { ServiceMap } from '@services/ServiceMap.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { CommandHandler } from '../../../CommandHandler.js';
import { createCommandRegistry } from '../../builtInCommands.js';
import type { CommandResult } from '../../CommandResult.js';

/** Fakes have only what the command under test uses. */
type Fakes = { [Name in keyof ServiceMap]?: unknown };

/** The application has one for its whole life, and here every session gets its own. */
const newRegistry = (): ServiceRegistry => Reflect.construct(ServiceRegistry, []);

/** What was typed goes the whole way: through the registry, the parser and the command. */
export function commandSession(services: Fakes = {}, agent: object = {}, registry = newRegistry()) {
  const commands = createCommandRegistry();
  const activityStream = new ActivityStream();
  for (const [name, instance] of Object.entries({ command_registry: commands, ...services })) {
    registry.registerInstance(name as keyof ServiceMap, instance as never);
  }
  const handler = new CommandHandler(registry);
  const routeOf = (kind: ConversationRoute['kind']) =>
    ({ id: kind === 'primary' ? 'main' : 'child', kind, agent, activityStream, isAvailable: () => true }) as unknown as ConversationRoute;
  const run = (input: string, kind: ConversationRoute['kind'] = 'primary') => handler.handleCommand(input, routeOf(kind));
  return {
    registry, commands, activityStream, run,
    /** Run a command and agree to what it asks. */
    confirm: async (input: string, kind?: ConversationRoute['kind']) => agree(await run(input, kind)),
  };
}

export function agree(result: CommandResult): Promise<CommandResult> {
  if (result.kind !== 'confirm') throw new Error(`Nothing was asked: ${JSON.stringify(result)}`);
  return result.act();
}
