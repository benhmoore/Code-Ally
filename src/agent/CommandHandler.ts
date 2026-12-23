import type { ConversationRoute } from '../services/ConversationRoute.js';
import type { ServiceRegistry } from '../services/ServiceRegistry.js';
import { formatError } from '../utils/errorUtils.js';
import { nearest } from '../utils/nearest.js';
import { failure, type CommandResult } from './commands/CommandResult.js';
import { actionNamed, parseArgs } from './commands/parseArgs.js';
import { movedTo } from './commands/renamed.js';

/** Runs a slash command as its spec describes it. */
export class CommandHandler {
  constructor(private readonly registry: ServiceRegistry) {}

  async handleCommand(input: string, route: ConversationRoute): Promise<CommandResult> {
    const [, name = '', rest = ''] = /^\/(\S*)\s*(.*)$/s.exec(input.trim()) ?? [];
    const word = /^\S*/.exec(rest)![0];
    const commands = this.registry.getRequired('command_registry');
    const command = commands.get(name);
    // What a command still has a use for is not a former name.
    const moved = command && (!word || actionNamed(command, word)) ? undefined : movedTo(name.toLowerCase(), word, !!command);
    if (moved) return failure(moved);
    if (!command) {
      const suggestion = nearest(name, commands.list(route.kind === 'child').map(({ name }) => name));
      return failure(`Unknown command /${name}. ${suggestion ? `Did you mean /${suggestion}?` : 'Use /help to see them all.'}`);
    }
    if (route.kind === 'child' && command.scope === 'primary-conversation') {
      return failure(`/${command.name} is about the main conversation. Go back to main to use it.`);
    }
    const parsed = parseArgs(command, rest);
    if ('error' in parsed) return failure(parsed.error, parsed.usage);
    try {
      return await parsed.action.run(parsed.args, { registry: this.registry, route });
    } catch (error) {
      return failure(formatError(error));
    }
  }
}
