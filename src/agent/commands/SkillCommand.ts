import { displayPath } from '@utils/pathUtils.js';
import { plural } from '@utils/format.js';
import { failure, notice, open, report } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const skillsOf = (context: CommandContext) => service(context, 'skill_manager', 'The list of skills');

export const skillCommand: CommandSpec = {
  name: 'skill',
  description: 'See the skills Ally can use',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'skills' }) }),
    action({
      name: 'list',
      description: 'List the skills',
      async run(_, context) {
        const skills = await skillsOf(context).listSkills();
        if (!skills.length) return report('No skills found.');
        return report([
          '| Name | Source | Description |',
          '|------|--------|-------------|',
          ...skills.map(({ name, source, description }) => `| ${name} | ${source} | ${description} |`),
        ].join('\n'));
      },
    }),
    action({
      name: 'show',
      description: 'Read a skill',
      args: [{ name: 'name', complete: 'skill' }],
      async run({ name }, context) {
        const skill = await skillsOf(context).getSkill(name);
        if (!skill) return failure(`No skill "${name}". Use /skill to see them.`);
        return report(`**${skill.name}** (${skill.source})\n\n${skill.description}\n\n${displayPath(skill.directory)}\n\n${skill.instructions}`);
      },
    }),
    action({
      name: 'reload',
      description: 'Read the skills from disk again',
      async run(_, context) {
        const skills = skillsOf(context);
        await skills.reload();
        return notice(`Read ${plural(skills.getSkillCount(), 'skill')} from disk`);
      },
    }),
  ],
};
