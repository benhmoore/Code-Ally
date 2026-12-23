import { ActivityEventType } from '@shared/index.js';
import { ask, done } from './CommandResult.js';
import { action, type CommandSpec } from './spec.js';

export const clearCommand: CommandSpec = {
  name: 'clear',
  description: 'Clear the conversation',
  category: 'Core',
  scope: 'foreground-conversation',
  actions: [action({
    run: (_, { registry, route }) => ask({
      question: 'Clear this conversation?',
      effect: 'Its saved history is deleted for good.',
      verb: 'Clear',
      danger: true,
    }, async () => {
      // It is saved before the view is emptied, so a failure leaves both as they are.
      await route.agent.clearConversation();
      // The plan went with the conversation, and nothing else would end the mode.
      if (route.kind === 'primary') registry.get('plan_mode_manager')?.reset();
      route.activityStream.emit({
        id: `clear-${Date.now()}`,
        type: ActivityEventType.CONVERSATION_CLEAR,
        timestamp: Date.now(),
        data: {},
      });
      return done;
    }),
  })],
};
