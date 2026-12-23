/**
 * PromptCommand - Manage saved prompts
 *
 * Usage:
 *   /prompt              - Browse prompts interactively
 *   /prompt <id>         - Insert prompt by ID
 *   /prompt add          - Add new prompt (select from messages or create new)
 *   /prompt edit <id>    - Edit an existing prompt
 *   /prompt delete <id>  - Delete prompt by ID
 *   /prompt list         - List all prompts
 *   /prompt clear        - Clear all saved prompts
 *
 * Autocomplete:
 *   - Searches by title, content, and tags
 *   - Shows match indicator (content match, tag match) when relevant
 */

import { isSubmittedPrompt } from '@services/conversationBounds.js';
import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import type { PromptLibraryManager } from '@services/PromptLibraryManager.js';
import { plural } from '@ui/theme/format.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';

export class PromptCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/prompt',
    description: 'Manage saved prompts',
    helpCategory: 'Prompts',
    subcommands: [
      { name: 'add', description: 'Create a new prompt' },
      { name: 'edit', description: 'Edit an existing prompt', args: '<id>' },
      { name: 'delete', destructive: true, description: 'Delete a prompt', args: '<id>' },
      { name: 'list', description: 'List all saved prompts' },
      { name: 'clear', completion: { enterBehavior: 'insert' }, description: 'Clear all saved prompts' },
    ],
  };

  static {
    CommandRegistry.register(PromptCommand.metadata);
  }

  readonly name = PromptCommand.metadata.name;
  readonly description = PromptCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    const [action, ...rest] = args;
    if (!action) return open({ kind: 'prompts' });
    const library = this.getRequiredService(serviceRegistry, 'prompt_library_manager', 'Prompt library');
    if ('kind' in library) return library;

    switch (action.toLowerCase()) {
      case 'add':
        return open({ kind: serviceRegistry.get('agent')?.getMessages().some(isSubmittedPrompt) ? 'newPrompt' : 'promptEditor' });
      case 'edit':
        return this.handleEdit(library, rest);
      case 'delete':
        return this.handleDelete(library, rest, context);
      case 'list':
        return this.handleList(library);
      case 'clear':
        return this.handleClear(library, context);
    }

    const prompt = await library.getPrompt(action);
    return prompt ? { kind: 'insert', text: prompt.content } : failure(`No saved prompt "${action}". Use /prompt to choose one.`);
  }

  /**
   * Edit an existing prompt by ID
   */
  private async handleEdit(
    promptLibraryManager: PromptLibraryManager,
    args: string[]
  ): Promise<CommandResult> {
    if (args.length === 0 || !args[0]) {
      return failure('Prompt ID required. Usage: /prompt edit <id>');
    }

    const promptId = args[0];

    try {
      // Get the existing prompt
      const prompt = await promptLibraryManager.getPrompt(promptId);

      if (!prompt) {
        return failure(`Prompt not found: ${promptId}`);
      }

      return open({ kind: 'promptEditor', id: prompt.id });
    } catch (error) {
      return failure(`Failed to load prompt: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Delete a prompt by ID
   */
  private async handleDelete(
    promptLibraryManager: PromptLibraryManager,
    args: string[],
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (args.length === 0 || !args[0]) {
      return failure('Prompt ID required. Usage: /prompt delete <id>');
    }

    const promptId = args[0];

    try {
      const prompt = await promptLibraryManager.getPrompt(promptId);

      if (!prompt) {
        return failure(`Prompt not found: ${promptId}`);
      }

      return await this.askFirst(context, {
        question: `Delete prompt "${prompt.title}"?`,
        effect: 'It cannot be recovered.',
        verb: 'Delete',
      }, async () => {
        await promptLibraryManager.deletePrompt(promptId);
        return notice(`Deleted prompt "${prompt.title}"`);
      });
    } catch (error) {
      return failure(`Failed to delete prompt: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * List all prompts
   */
  private async handleList(promptLibraryManager: PromptLibraryManager): Promise<CommandResult> {
    try {
      const prompts = await promptLibraryManager.getPrompts();

      if (prompts.length === 0) {
        return report('No saved prompts. Use `/prompt add` to create one.');
      }

      let output = '**Saved Prompts**\n\n';
      output += '| ID | Title | Tags | Created |\n';
      output += '|----|-------|------|----------|\n';

      prompts.forEach(prompt => {
        const date = new Date(prompt.createdAt).toLocaleDateString();
        const tags = prompt.tags && prompt.tags.length > 0 ? prompt.tags.join(', ') : '-';

        output += `| \`${prompt.id}\` | ${prompt.title} | ${tags} | ${date} |\n`;
      });

      output += '\n---\n\n';
      output += '**Commands**\n';
      output += '`/prompt <id>`  Insert prompt\n';
      output += '`/prompt edit <id>`  Edit prompt\n';
      output += '`/prompt delete <id>`  Delete prompt';

      return report(output);
    } catch (error) {
      return failure(`Failed to list prompts: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Clear all prompts from the library
   */
  private async handleClear(
    promptLibraryManager: PromptLibraryManager,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    try {
      const prompts = await promptLibraryManager.getPrompts();

      if (prompts.length === 0) {
        return notice('No prompts to clear.');
      }

      return await this.askFirst(context, {
        question: `Delete all ${plural(prompts.length, 'saved prompt')}?`,
        effect: 'They cannot be recovered.',
        verb: 'Delete',
      }, async () => {
        await promptLibraryManager.clearAllPrompts();
        return notice(`Deleted ${plural(prompts.length, 'saved prompt')}`);
      });
    } catch (error) {
      return failure(`Failed to clear prompts: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}
