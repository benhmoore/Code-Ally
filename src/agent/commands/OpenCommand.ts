import { existsSync } from 'node:fs';
import { displayPath } from '@ui/theme/format.js';
import { openExternal } from '@utils/openExternal.js';
import { resolvePath } from '@utils/pathUtils.js';
import { failure, notice, type CommandResult } from './CommandResult.js';
import { unquote } from './parseArgs.js';
import { action, type CommandSpec } from './spec.js';

/** Open a file or web address in the application that is set up for it. */
export async function openInApp(target: string): Promise<CommandResult> {
  const isUrl = /^https?:\/\//i.test(target);
  const resolved = isUrl ? target : resolvePath(target);
  const shown = isUrl ? target : displayPath(resolved);
  if (!isUrl && !existsSync(resolved)) return failure(`File not found: ${shown}`);
  await openExternal(resolved);
  return notice(`Opened ${shown}`);
}

export const openCommand: CommandSpec = {
  name: 'open',
  description: 'Open a file or web address in its default app',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [action({
    description: 'Open a file or web address, or else the last file Ally touched',
    args: [{ name: 'path', optional: true, rest: true, complete: 'path' }],
    run({ path }, { registry }) {
      const target = path ? unquote(path) : registry.get('file_interaction_tracker')?.getLastTouched();
      return target ? openInApp(target) : failure('Ally has not touched a file yet', '/open <path>');
    },
  })],
};
