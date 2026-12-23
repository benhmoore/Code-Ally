/** The instruction files that Ally reads: ALLY.md in the project, and the one of the profile. */
import { existsSync } from 'node:fs';
import { InstructionsCommand } from '@agent/commands/InstructionsCommand.js';
import { ProjectCommand } from '@agent/commands/ProjectCommand.js';
import { getActiveProfile, getProfileInstructionsFile, getProjectInstructionsFile } from '@config/paths.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource } from '../pages/page.js';
import { displayPath } from '../theme/format.js';
import { runCommand, type SurfaceContext } from './context.js';

export const projectInstructionsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('project instructions', () => {
  const file = getProjectInstructionsFile();
  const run = (action: string, to?: 'root') => runCommand(new ProjectCommand(), registry, [action], to);
  const unavailable = existsSync(file) ? undefined : 'not created yet';
  return {
    kind: 'list',
    title: 'Project instructions',
    text: 'Ally reads ALLY.md at the start of every conversation in this project.',
    rows: [
      { id: 'view', label: 'Read ALLY.md', unavailable, run: { label: 'read', run: () => run('view') } },
      { id: 'edit', label: 'Open ALLY.md in the default app', unavailable, run: { label: 'open', run: () => run('edit') } },
      { id: 'init', label: 'Create ALLY.md from this project…', run: { label: 'start', run: async () => ({ to: 'surface', surface: { kind: 'project' } }) } },
      { id: 'clear', label: 'Delete ALLY.md…', danger: true, unavailable, open: { verb: 'review', page: confirm({
        question: 'Delete ALLY.md?',
        effect: `${displayPath(file)} will be removed from this project.`,
        verb: 'Delete',
        run: () => run('clear', 'root'),
      }) } },
    ],
  };
});

export const profileInstructionsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('profile instructions', () => ({
  kind: 'list',
  title: 'Profile instructions',
  meta: getActiveProfile(),
  text: 'They apply to every project in this profile.',
  rows: [
    { id: 'view', label: 'Read instructions', run: { label: 'read', run: () => runCommand(new InstructionsCommand(), registry, ['view']) } },
    { id: 'edit', label: 'Open instructions in the default app', detail: `${displayPath(getProfileInstructionsFile())} is created if needed.`,
      run: { label: 'open', run: () => runCommand(new InstructionsCommand(), registry, ['edit']) } },
  ],
}));
