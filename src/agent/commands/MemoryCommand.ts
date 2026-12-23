/**
 * MemoryCommand - Inspect and manage autonomous project memory
 *
 * The agent maintains memory on its own via the memory tool; this command gives
 * the user a window into that store and a way to prune it. Memory lives globally
 * under ~/.ally/projects/<key>/memory, separate from the committed ALLY.md.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import type { MemoryService } from '@services/MemoryService.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata, Interaction } from './types.js';

export class MemoryCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/memory',
    description: 'Inspect and manage project memory',
    helpCategory: 'Memory',
    subcommands: [
      { name: 'list', description: 'List all remembered facts' },
      { name: 'show', description: 'Show one memory in full', args: '<name>' },
      { name: 'forget', destructive: true, aliases: ['delete'], description: 'Delete a memory', args: '<name>' },
    ],
  };

  static {
    CommandRegistry.register(MemoryCommand.metadata);
  }

  readonly name = MemoryCommand.metadata.name;
  readonly description = MemoryCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: Interaction,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'memory' });
    }
    const memoryService = this.getRequiredService(serviceRegistry, 'memory_service', 'Memory');
    if ('kind' in memoryService) {
      return memoryService;
    }

    const subcommand = (args[0] || 'list').toLowerCase();
    const target = args.slice(1).join(' ').trim();

    switch (subcommand) {
      case 'list':
        return this.handleList(memoryService);
      case 'show':
        return this.handleShow(memoryService, target);
      case 'forget':
      case 'delete':
        return this.handleForget(memoryService, target, context);
      default:
        return failure(`Unknown memory subcommand: ${subcommand}. Try list, show, or forget.`);
    }
  }

  private async handleList(memoryService: MemoryService): Promise<CommandResult> {
    const records = await memoryService.list();
    if (records.length === 0) {
      return report('No memories yet. Ally saves them automatically as it learns about this project.');
    }

    let output = `**Project Memory** (${records.length})\n\n`;
    let currentType = '';
    for (const record of records) {
      if (record.type !== currentType) {
        currentType = record.type;
        output += `**${currentType}**\n`;
      }
      output += `\`${record.name}\`  ${record.description}\n`;
    }
    output += `\nStored in ${memoryService.getMemoryDir()}`;
    return report(output);
  }

  private async handleShow(memoryService: MemoryService, name: string): Promise<CommandResult> {
    if (!name) {
      return failure('Usage: /memory show <name>');
    }
    const [record] = await memoryService.recall({ name });
    if (!record) {
      return failure(`No memory named "${name}". Use /memory list to see what's stored.`);
    }
    return report(`**${record.name}** (${record.type})\n${record.description}\n\n${record.body}`);
  }

  private async handleForget(
    memoryService: MemoryService,
    name: string,
    context?: Interaction,
  ): Promise<CommandResult> {
    if (!name) {
      return failure('Usage: /memory forget <name>');
    }
    const [record] = await memoryService.recall({ name });
    if (!record) return failure(`No memory named "${name}".`);
    return this.askFirst(context, {
      question: `Forget "${name}"?`,
      effect: 'Ally will no longer know this in new conversations.',
      verb: 'Forget',
      details: { markdown: [record.description, record.body].filter(Boolean).join('\n\n') },
    }, async () => await memoryService.delete(name)
      ? notice(`Forgot: ${name}`)
      : failure(`No memory named "${name}".`));
  }
}
