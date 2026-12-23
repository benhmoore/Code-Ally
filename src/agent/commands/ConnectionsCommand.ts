import { open } from './CommandResult.js';
import { action, type CommandSpec } from './spec.js';

export const connectionsCommand: CommandSpec = {
  name: 'connections',
  description: 'Manage model servers and their backups',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'connections' }) }),
    action({ name: 'add', description: 'Add a model server', run: () => open({ kind: 'connections', add: true }) }),
  ],
};
