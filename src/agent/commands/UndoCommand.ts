import { open } from './CommandResult.js';
import { action, service, type CommandSpec } from './spec.js';

export const undoCommand: CommandSpec = {
  name: 'undo',
  description: 'Undo file changes',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [action({
    run(_, context) {
      service(context, 'patch_manager', 'The record of file changes');
      return open({ kind: 'undo' });
    },
  })],
};
