/**
 * SkillCommand - Manage skills
 *
 * Provides subcommands for:
 * - list: List all available skills
 * - show: Show detailed instructions for a skill
 * - reload: Reload skills from disk
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { plural } from '@ui/theme/format.js';

export class SkillCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/skill',
    description: 'Manage skills',
    helpCategory: 'Core',
    subcommands: [
      { name: 'list', aliases: ['ls'], description: 'List available skills' },
      { name: 'show', description: 'Show skill details', args: '<name>' },
      { name: 'reload', description: 'Reload skills from disk' },
    ],
  };

  static {
    CommandRegistry.register(SkillCommand.metadata);
  }

  readonly name = SkillCommand.metadata.name;
  readonly description = SkillCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'skills' });
    }

    // No args - show help
    if (args.length === 0) {
      return this.showHelp();
    }

    const subcommand = args[0]!;
    const restArgs = args.slice(1);

    switch (subcommand.toLowerCase()) {
      case 'list':
      case 'ls':
        return this.handleList(serviceRegistry);
      case 'show':
        return this.handleShow(restArgs.join(' '), serviceRegistry);
      case 'reload':
        return this.handleReload(serviceRegistry);
      default:
        return failure(`Unknown skill subcommand: ${subcommand}. Use /help skill for available commands.`);
    }
  }

  private showHelp(): CommandResult {
    const meta = SkillCommand.metadata;

    const lines = meta.subcommands!.map(sub => {
      const cmd = sub.args
        ? `${meta.name} ${sub.name} ${sub.args}`
        : `${meta.name} ${sub.name}`;
      return `\`${cmd}\`  ${sub.description}`;
    });

    return report(`**Skill Commands**\n${lines.join('\n')}`);
  }

  private async handleList(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const skillManager = serviceRegistry.getSkillManager();
    if (!skillManager) {
      return failure('Skill system not available');
    }

    const skills = await skillManager.listSkills();

    if (skills.length === 0) {
      return report('No skills available.');
    }

    let output = '**Available Skills**\n\n';
    output += '| Name | Source | Description |\n';
    output += '|------|--------|-------------|\n';

    for (const skill of skills) {
      output += `| ${skill.name} | ${skill.source} | ${skill.description} |\n`;
    }

    return report(output);
  }

  private async handleShow(name: string, serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    if (!name) {
      return failure('Skill name required. Usage: /skill show <name>');
    }

    const skillManager = serviceRegistry.getSkillManager();
    if (!skillManager) {
      return failure('Skill system not available');
    }

    const skill = await skillManager.getSkill(name);

    if (!skill) {
      return failure(`No skill named "${name}"`);
    }

    let output = `**Skill: ${skill.name}**\n\n`;
    output += `| Property | Value |\n`;
    output += `|----------|-------|\n`;
    output += `| Source | ${skill.source} |\n`;
    output += `| Directory | ${skill.directory} |\n`;
    output += `| Description | ${skill.description} |\n\n`;
    output += `**Instructions**\n\n${skill.instructions}`;

    return report(output);
  }

  private async handleReload(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const skillManager = serviceRegistry.getSkillManager();
    if (!skillManager) {
      return failure('Skill system not available');
    }

    await skillManager.reload();
    const count = skillManager.getSkillCount();

    return notice(`Reloaded ${plural(count, 'skill')} from disk`);
  }
}
