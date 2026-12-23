/**
 * ProjectCommand - Manage project context
 *
 * Provides project management functionality including initialization,
 * viewing, clearing, and editing project context.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { getProjectInstructionsFile } from '../../config/paths.js';
import { OpenCommand } from './OpenCommand.js';
import { displayPath } from '@ui/theme/format.js';
import { existsSync } from 'node:fs';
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

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'projectInstructions' });
    }

    const argString = args.join(' ').trim();

    // No args → show help/usage
    if (!argString) {
      return report(`Project Commands:
  /project init    - Initialize project context
  /project edit    - Edit project file
  /project view    - View project file
  /project clear   - Delete ALLY.md
`);
    }

    const parts = argString.split(/\s+/);
    const subcommand = parts[0];
    if (!subcommand) {
      return failure('Invalid project command');
    }

    switch (subcommand.toLowerCase()) {
      case 'init':
        return open({ kind: 'project' });
      case 'view':
        return this.handleView();
      case 'clear':
        return this.handleClear(context);
      case 'edit':
        return new OpenCommand().execute([getProjectInstructionsFile()], [], serviceRegistry);
      default:
        return failure(`Unknown project subcommand: ${subcommand}`);
    }
  }

  /**
   * View ALLY.md contents
   */
  private async handleView(): Promise<CommandResult> {
    const allyPath = getProjectInstructionsFile();

    let content: string;
    try {
      content = await readFile(allyPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return report('No ALLY.md found. Use /project init to create one.');
    }

    return report(`${allyPath}\n\n${content.trim()}`);
  }

  /**
   * Delete ALLY.md
   */
  private async handleClear(context?: CommandExecutionContext): Promise<CommandResult> {
    const allyPath = getProjectInstructionsFile();
    if (!existsSync(allyPath)) return failure('There is no ALLY.md in this project');
    return this.askFirst(context, {
      question: 'Delete ALLY.md?',
      effect: `${displayPath(allyPath)} will be removed from this project.`,
      verb: 'Delete',
    }, async () => {
      await rm(allyPath);
      return notice(`Deleted ${displayPath(allyPath)}`);
    });
  }
}
