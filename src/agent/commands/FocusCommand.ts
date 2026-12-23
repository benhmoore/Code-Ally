import { failure, notice, report } from './CommandResult.js';
import { unquote } from './parseArgs.js';
import { action, service, type CommandSpec } from './spec.js';

export const focusCommand: CommandSpec = {
  name: 'focus',
  description: 'Limit file access to one directory',
  category: 'Project',
  scope: 'primary-conversation',
  actions: [
    action({
      args: [{ name: 'path', optional: true, rest: true, complete: 'directory' }],
      async run({ path }, context) {
        const focus = service(context, 'focus_manager', 'Focus');
        if (!path) {
          return report(focus.isFocused()
            ? `Focused on ${focus.getFocusDisplay()}. Use \`/focus clear\` to work in the whole project again.`
            : 'No focus is set. Use `/focus <path>` to set one.');
        }
        const { success, message } = await focus.setFocus(unquote(path));
        return success ? notice(message) : failure(message);
      },
    }),
    action({
      name: 'clear',
      description: 'Work in the whole project again',
      run(_, context) {
        const { success, message } = service(context, 'focus_manager', 'Focus').clearFocus();
        return success ? notice(message) : failure(message);
      },
    }),
  ],
};
