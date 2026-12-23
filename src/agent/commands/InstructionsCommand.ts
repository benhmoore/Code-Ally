/** The instructions of the profile, which apply to every project. */
import { writeFile } from 'node:fs/promises';
import { getActiveProfile, getProfileInstructionsFile } from '@config/paths.js';
import { readTextIfExists } from '@utils/fileUtils.js';
import { open, report } from './CommandResult.js';
import { openInApp } from './OpenCommand.js';
import { action, type CommandSpec } from './spec.js';

export const instructionsCommand: CommandSpec = {
  name: 'instructions',
  description: 'Read and edit the instructions of this profile',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'profileInstructions' }) }),
    action({
      name: 'view',
      description: 'Read the instructions',
      async run() {
        const text = (await readTextIfExists(getProfileInstructionsFile()))?.trim();
        return report(text
          ? `**Instructions of the profile ${getActiveProfile()}**\n\n${text}`
          : `The profile ${getActiveProfile()} has no instructions yet. Use \`/instructions edit\` to write some.`);
      },
    }),
    action({
      name: 'edit',
      description: 'Open the instructions in the default app',
      async run() {
        const file = getProfileInstructionsFile();
        // Only a new file is created, so that nothing another session saved is lost.
        await writeFile(file, '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        return openInApp(file);
      },
    }),
  ],
};
