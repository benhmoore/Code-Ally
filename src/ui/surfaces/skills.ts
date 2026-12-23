import { SkillCommand } from '@agent/commands/SkillCommand.js';
import { page, type PageSource } from '../pages/page.js';
import { displayPath } from '../theme/format.js';
import { runCommand, type SurfaceContext } from './context.js';

export const skillsPage = ({ registry }: SurfaceContext): PageSource => page('skills', async () => {
  const manager = registry.getSkillManager();
  if (!manager) throw new Error('Skills are unavailable');
  const skills = await manager.listSkills();
  return {
    kind: 'list',
    title: 'Skills',
    text: skills.length ? undefined : 'No skills found.',
    rows: [
      ...skills.map(({ name, source, description }) => ({
        id: `skill:${name}`, label: name, meta: source, detail: description,
        open: { verb: 'read', page: page('skill', async () => {
          const skill = await manager.getSkill(name);
          if (!skill) throw new Error(`"${name}" no longer exists`);
          return {
            kind: 'report', title: skill.name, meta: skill.source,
            facts: [{ label: 'Folder', value: displayPath(skill.directory) }],
            body: { markdown: `${skill.description}\n\n${skill.instructions}` },
          };
        }) },
      })),
      { id: 'reload', label: 'Reload from disk', run: { label: 'reload', run: () => runCommand(new SkillCommand(), registry, ['reload']) } },
    ],
  };
});
