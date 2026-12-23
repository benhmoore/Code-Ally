/** The instruction files that Ally reads: ALLY.md in the project, and the one of the profile. */
import { existsSync } from 'node:fs';
import { instructionsCommand } from '@agent/commands/InstructionsCommand.js';
import { projectCommand } from '@agent/commands/ProjectCommand.js';
import { getActiveProfile, getProfileInstructionsFile, getProjectInstructionsFile } from '@config/paths.js';
import { nested, page, type PageSource } from '../pages/page.js';
import { readTextIfExists } from '@utils/fileUtils.js';
import { displayPath } from '@utils/pathUtils.js';
import { runCommand, type SurfaceContext } from './context.js';
import { projectPage } from './project.js';

export const projectInstructionsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('project instructions', () => {
  const file = getProjectInstructionsFile();
  const run = (action: string, to?: 'root') => runCommand(registry, projectCommand, action, {}, to);
  const unavailable = existsSync(file) ? undefined : 'not created yet';
  return {
    kind: 'list',
    title: 'Project instructions',
    text: 'Ally reads ALLY.md at the start of every conversation in this project.',
    rows: [
      { id: 'view', label: 'Read ALLY.md', unavailable, run: { label: 'read', run: () => run('view') } },
      { id: 'edit', label: 'Open ALLY.md in the default app', unavailable, run: { label: 'open', run: () => run('edit') } },
      { id: 'init', label: unavailable ? 'Create ALLY.md from this project…' : 'Add to or replace ALLY.md…', open: { verb: 'start', page: nested(projectPage({ registry })) } },
      { id: 'remove', label: 'Remove ALLY.md…', danger: true, unavailable, run: { label: 'review', run: () => run('remove', 'root') } },
    ],
  };
});

export const profileInstructionsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('profile instructions', async () => ({
  kind: 'list',
  title: 'Profile instructions',
  meta: getActiveProfile(),
  text: 'They apply to every project in this profile.',
  rows: [
    { id: 'view', label: 'Read instructions', unavailable: (await readTextIfExists(getProfileInstructionsFile()))?.trim() ? undefined : 'not written yet',
      run: { label: 'read', run: () => runCommand(registry, instructionsCommand, 'view') } },
    { id: 'edit', label: 'Open instructions in the default app', detail: `${displayPath(getProfileInstructionsFile())} is created if needed.`,
      run: { label: 'open', run: () => runCommand(registry, instructionsCommand, 'edit') } },
  ],
}));
