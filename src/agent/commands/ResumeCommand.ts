import { failure, open } from './CommandResult.js';
import { action, service, type CommandSpec } from './spec.js';

export const resumeCommand: CommandSpec = {
  name: 'resume',
  description: 'Continue a saved session',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [action({
    args: [{ name: 'session', optional: true, complete: 'session' }],
    async run({ session }, context) {
      if (!session) return open({ kind: 'sessions' });
      return await service(context, 'session_manager', 'Session storage').sessionExists(session)
        ? { kind: 'resume', sessionId: session }
        : failure(`No session "${session}". Use /resume to choose one.`);
    },
  })],
};
