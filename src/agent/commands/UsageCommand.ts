import type { UsagePeriod } from '@shared/surface.js';
import { open } from './CommandResult.js';
import { action, type CommandSpec } from './spec.js';

const period = (name: UsagePeriod, description: string) =>
  action({ name, description, run: () => open({ kind: 'usage', period: name }) });

export const usageCommand: CommandSpec = {
  name: 'usage',
  description: 'See estimated costs, tokens and activity across projects',
  category: 'Core',
  scope: 'application',
  actions: [
    action({ run: () => open({ kind: 'usage' }) }),
    period('session', 'Show this session, including delegated work'),
    period('today', 'Show today’s usage'),
    period('week', 'Show the last 7 days'),
    period('month', 'Show the last 30 days'),
    period('all', 'Show all recorded usage'),
  ],
};
