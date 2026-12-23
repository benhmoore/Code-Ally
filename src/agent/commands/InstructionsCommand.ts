/** The user's own instructions, which apply to every project. */
import { writeFile } from 'node:fs/promises';
import { INSTRUCTIONS_FILE } from '@config/paths.js';
import { readTextIfExists } from '@utils/fileUtils.js';
import { open, report } from './CommandResult.js';
import { openInApp } from './OpenCommand.js';
import { action, type CommandSpec } from './spec.js';

export const instructionsCommand: CommandSpec = {
  name: 'instructions',
  description: 'Read and edit your instructions for every project',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'instructions' }) }),
    action({
      name: 'view',
      description: 'Read the instructions',
      async run() {
        const text = (await readTextIfExists(INSTRUCTIONS_FILE))?.trim();
        return report(text
          ? `**Your instructions**\n\n${text}`
          : 'You have no instructions yet. Use `/instructions edit` to write some.');
      },
    }),
    action({
      name: 'edit',
      description: 'Open the instructions in the default app',
      async run() {
        // Only a new file is created, so that nothing another session saved is lost.
        await writeFile(INSTRUCTIONS_FILE, '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        return openInApp(INSTRUCTIONS_FILE);
      },
    }),
  ],
};
