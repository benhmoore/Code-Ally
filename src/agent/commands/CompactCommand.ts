import { done, notice } from './CommandResult.js';
import { action, type CommandSpec } from './spec.js';

export const compactCommand: CommandSpec = {
  name: 'compact',
  description: 'Summarize the conversation to free context',
  category: 'Core',
  scope: 'foreground-conversation',
  actions: [action({
    args: [{ name: 'instructions', optional: true, rest: true }],
    async run({ instructions }, { route }) {
      try {
        await route.agent.requestCompaction({ customInstructions: instructions });
        return done;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return notice('Compaction interrupted');
        throw error;
      }
    },
  })],
};
