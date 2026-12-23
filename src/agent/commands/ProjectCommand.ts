/** ALLY.md, the instructions of this project. */
import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { getProjectInstructionsFile } from '@config/paths.js';
import { displayPath } from '@utils/pathUtils.js';
import { readTextIfExists } from '@utils/fileUtils.js';
import { ask, failure, notice, open, report } from './CommandResult.js';
import { openInApp } from './OpenCommand.js';
import { action, type CommandSpec } from './spec.js';

const NO_FILE = 'This project has no ALLY.md. Use /project init to write one.';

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
          ? NO_FILE
          : `**${displayPath(file)}**\n\n${text.trim()}`);
      },
    }),
    action({
      name: 'edit',
      description: 'Open ALLY.md in the default app',
      run() {
        const file = getProjectInstructionsFile();
        return existsSync(file) ? openInApp(file) : failure(NO_FILE);
      },
    }),
    action({
      name: 'remove',
      description: 'Remove ALLY.md',
      run() {
        const file = getProjectInstructionsFile();
        if (!existsSync(file)) return failure(NO_FILE);
        return ask({
          question: 'Remove ALLY.md?',
          effect: `${displayPath(file)} is deleted from this project.`,
          verb: 'Remove',
          danger: true,
        }, async () => {
          await rm(file);
          return notice(`Removed ${displayPath(file)}`);
        });
      },
    }),
  ],
};
