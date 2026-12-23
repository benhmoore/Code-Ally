/** ALLY.md, the instructions of this project. */
import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { getProjectInstructionsFile } from '@config/paths.js';
import { displayPath } from '@ui/theme/format.js';
import { readTextIfExists } from '@utils/fileUtils.js';
import { ask, failure, notice, open, report } from './CommandResult.js';
import { openInApp } from './OpenCommand.js';
import { action, type CommandSpec } from './spec.js';

export const projectCommand: CommandSpec = {
  name: 'project',
  description: 'Read and edit the instructions of this project',
  category: 'Project',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'projectInstructions' }) }),
    action({ name: 'init', description: 'Write ALLY.md from a few questions', run: () => open({ kind: 'project' }) }),
    action({
      name: 'view',
      description: 'Read ALLY.md',
      async run() {
        const file = getProjectInstructionsFile();
        const text = await readTextIfExists(file);
        return report(text === undefined
          ? 'This project has no ALLY.md. Use `/project init` to write one.'
          : `**${displayPath(file)}**\n\n${text.trim()}`);
      },
    }),
    action({ name: 'edit', description: 'Open ALLY.md in the default app', run: () => openInApp(getProjectInstructionsFile()) }),
    action({
      name: 'remove',
      description: 'Remove ALLY.md',
      run() {
        const file = getProjectInstructionsFile();
        if (!existsSync(file)) return failure('This project has no ALLY.md');
        return ask({
          question: 'Remove ALLY.md?',
          effect: `${displayPath(file)} is deleted from this project.`,
          verb: 'Remove',
        }, async () => {
          await rm(file);
          return notice(`Removed ${displayPath(file)}`);
        });
      },
    }),
  ],
};
