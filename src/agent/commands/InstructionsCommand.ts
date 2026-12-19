/**
 * InstructionsCommand - Manage profile-level custom instructions
 *
 * Provides management of the profile-specific instructions.md file,
 * which contains custom instructions that apply across all projects
 * when using the current profile.
 */

import { Command } from './Command.js';
import { ActivityEventType, type Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { getProfileInstructionsFile, getActiveProfile } from '../../config/paths.js';
import { readFile, writeFile } from 'node:fs/promises';
import { OpenCommand } from './OpenCommand.js';

export class InstructionsCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/instructions',
    description: 'Manage profile-level custom instructions',
    helpCategory: 'Core',
    subcommands: [
      { name: 'view', description: 'View custom instructions' },
      { name: 'edit', description: 'Edit custom instructions' },
    ],
  };

  static {
    CommandRegistry.register(InstructionsCommand.metadata);
  }

  readonly name = InstructionsCommand.metadata.name;
  readonly description = InstructionsCommand.metadata.description;
  protected readonly useYellowOutput = InstructionsCommand.metadata.useYellowOutput ?? false;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return this.emitActivityEvent(serviceRegistry, ActivityEventType.COMMAND_MENU_REQUEST, { menu: 'instructions' });
    }

    const argString = args.join(' ').trim();

    // No args → show help/usage
    if (!argString) {
      const profileName = getActiveProfile();
      return {
        handled: true,
        response: `Instructions Commands (profile: ${profileName}):
  /instructions view    - View custom instructions
  /instructions edit    - Edit custom instructions
`,
      };
    }

    const parts = argString.split(/\s+/);
    const subcommand = parts[0];
    if (!subcommand) {
      return { handled: true, response: 'Invalid instructions command' };
    }

    switch (subcommand.toLowerCase()) {
      case 'view':
        return this.handleView();
      case 'edit':
        return this.handleEdit(serviceRegistry);
      default:
        return {
          handled: true,
          response: `Unknown instructions subcommand: ${subcommand}`,
        };
    }
  }

  /**
   * View custom instructions - read and display the instructions file
   */
  private async handleView(): Promise<CommandResult> {
    const profileName = getActiveProfile();
    const filePath = getProfileInstructionsFile();

    try {
      const content = await readFile(filePath, 'utf-8');
      return {
        handled: true,
        response: content.trim()
          ? `Custom instructions for profile '${profileName}':\n\n${content}`
          : `No instructions yet for profile '${profileName}'. Use /instructions edit to add them.`,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return this.createError(`Failed to read instructions: ${error}`);
      return this.createResponse(`No custom instructions found for profile '${profileName}'. Use /instructions edit to create them.`);
    }
  }

  private async handleEdit(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const filePath = getProfileInstructionsFile();
    try {
      // Exclusive creation avoids overwriting instructions saved by another session.
      await writeFile(filePath, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return this.createError(`Failed to create instructions file: ${error}`);
    }
    return new OpenCommand().execute([filePath], [], serviceRegistry);
  }
}
