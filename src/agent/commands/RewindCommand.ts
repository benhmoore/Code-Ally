import { open } from './CommandResult.js';
import { action, type CommandSpec } from './spec.js';

export const rewindCommand: CommandSpec = {
  name: 'rewind',
  description: 'Go back to an earlier message',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [action({ run: () => open({ kind: 'rewind' }) })],
};
