/**
 * ProjectCommand - Manage project context
 *
 * Provides project management functionality including initialization,
 * viewing, clearing, and editing project context.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import { ActivityEventType } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { getProjectInstructionsFile } from '../../config/paths.js';
import { OpenCommand } from './OpenCommand.js';
import { readFile, rm } from 'node:fs/promises';

export class ProjectCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/project',
    description: 'Manage project configuration',
    helpCategory: 'Project',
    subcommands: [
      { name: 'init', description: 'Initialize ALLY.md' },
      { name: 'edit', description: 'Open ALLY.md in the default application' },
      { name: 'view', description: 'View ALLY.md' },
      { name: 'clear', destructive: true, description: 'Delete ALLY.md' },
    ],
  };

  static {
    CommandRegistry.register(ProjectCommand.metadata);
  }

  readonly name = ProjectCommand.metadata.name;
  readonly description = ProjectCommand.metadata.description;
  protected readonly useYellowOutput = ProjectCommand.metadata.useYellowOutput ?? false;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return this.emitActivityEvent(serviceRegistry, ActivityEventType.COMMAND_MENU_REQUEST, { menu: 'project' });
    }

    const argString = args.join(' ').trim();

    // No args → show help/usage
    if (!argString) {
      return {
        handled: true,
        response: `Project Commands:
  /project init    - Initialize project context
  /project edit    - Edit project file
  /project view    - View project file
  /project clear   - Delete ALLY.md
`,
      };
    }

    const parts = argString.split(/\s+/);
    const subcommand = parts[0];
    if (!subcommand) {
      return { handled: true, response: 'Invalid project command' };
    }

    switch (subcommand.toLowerCase()) {
      case 'init':
        return this.handleInit(serviceRegistry);
      case 'view':
        return this.handleView();
      case 'clear':
        return this.handleClear();
      case 'edit':
        return new OpenCommand().execute([getProjectInstructionsFile()], [], serviceRegistry);
      default:
        return {
          handled: true,
          response: `Unknown project subcommand: ${subcommand}`,
        };
    }
  }

  /**
   * Initialize project context - shows modal UI
   */
  private async handleInit(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    // Emit project wizard request event
    return this.emitActivityEvent(
      serviceRegistry,
      ActivityEventType.PROJECT_WIZARD_REQUEST,
      {},
      'project_wizard'
    );
  }

  /**
   * View ALLY.md contents - multi-line output, not yellow
   */
  private async handleView(): Promise<CommandResult> {
    const allyPath = getProjectInstructionsFile();

    let content: string;
    try {
      content = await readFile(allyPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return {
        handled: true,
        response: 'No ALLY.md found. Use /project init to create one.',
      };
    }

    return { handled: true, response: `${allyPath}\n\n${content.trim()}` };
  }

  /**
   * Delete ALLY.md - yellow output
   */
  private async handleClear(): Promise<CommandResult> {
    const allyPath = getProjectInstructionsFile();
    try {
      await rm(allyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.createConfirmation('No ALLY.md to clear.');
      throw error;
    }
    return this.createConfirmation(`Removed ${allyPath}.`);
  }
}
