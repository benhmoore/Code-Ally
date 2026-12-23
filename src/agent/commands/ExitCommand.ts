import { action, type CommandSpec } from './spec.js';

export const exitCommand: CommandSpec = {
  name: 'exit',
  description: 'Exit Ally',
  category: 'Core',
  scope: 'application',
  actions: [action({ run: () => ({ kind: 'exit' }) })],
};
