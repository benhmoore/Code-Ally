import { setTerminalTitle } from '@utils/terminal.js';
import { failure, notice } from './CommandResult.js';
import { action, service, type CommandSpec } from './spec.js';

export const renameCommand: CommandSpec = {
  name: 'rename',
  description: 'Rename this session',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [action({
    args: [{ name: 'title', rest: true }],
    async run({ title }, context) {
      const sessions = service(context, 'session_manager', 'Session storage');
      const current = sessions.getCurrentSession();
      if (!current) return failure('There is no session to rename yet');
      const saved = await sessions.updateMetadata(current, {
        title,
        // It is not replaced by a generated one.
        userSetTitle: true,
        lastTitleGeneratedAt: Date.now(),
      });
      if (!saved) return failure('The title could not be saved');
      setTerminalTitle(title);
      return notice(`Renamed to ${title}`);
    },
  })],
};
