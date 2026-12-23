import { createDirectoryAddedReminder, createDirectoryRemovedReminder } from '@utils/messageUtils.js';
import { failure, notice, report, type CommandResult } from './CommandResult.js';
import { unquote } from './parseArgs.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const managerOf = (context: CommandContext) => service(context, 'additional_dirs_manager', 'The list of directories');

/** Ally is told what it can reach now. The path is only given when that has changed. */
function tell(
  { success, message, path }: { success: boolean; message: string; path?: string },
  { route }: CommandContext,
  reminder: typeof createDirectoryAddedReminder,
): CommandResult {
  if (success && path) route.agent.addMessage(reminder(path));
  return success ? notice(message) : failure(message);
}

export const dirsCommand: CommandSpec = {
  name: 'dirs',
  description: 'Let Ally work in more directories',
  category: 'Project',
  scope: 'primary-conversation',
  actions: [
    action({
      description: 'List the additional directories',
      run(_, context) {
        const paths = managerOf(context).getDisplayPaths();
        return report(paths.length
          ? ['**Additional directories**', '', ...paths.map(path => `- ${path}`)].join('\n')
          : 'No additional directories. Use `/dirs add <path>` to let Ally work in one.');
      },
    }),
    action({
      name: 'add',
      description: 'Add a directory',
      args: [{ name: 'path', rest: true, complete: 'directory' }],
      run: async ({ path }, context) => tell(await managerOf(context).addDirectory(unquote(path)), context, createDirectoryAddedReminder),
    }),
    action({
      name: 'remove',
      description: 'Remove a directory',
      args: [{ name: 'path', rest: true, complete: 'added-directory' }],
      run: ({ path }, context) => tell(managerOf(context).removeDirectory(unquote(path)), context, createDirectoryRemovedReminder),
    }),
  ],
};
