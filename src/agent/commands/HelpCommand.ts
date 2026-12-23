import { failure, open, report } from './CommandResult.js';
import { action, service, type CommandSpec } from './spec.js';

export const helpCommand: CommandSpec = {
  name: 'help',
  description: 'Browse and search commands',
  category: 'Core',
  scope: 'application',
  actions: [action({
    args: [{ name: 'topic', optional: true, rest: true, complete: 'help-topic' }],
    run({ topic }, context) {
      if (!topic) return open({ kind: 'help' });
      const sections = service(context, 'command_registry', 'Help').searchHelp(topic, context.route.kind === 'child');
      if (!sections.length) return failure(`No help about "${topic}". Use /help to browse.`);
      return report(sections.map(({ name, entries }) => [
        `**${name}**`,
        ...entries.map(({ usage, description }) => `- \`${usage}\` ${description}`),
      ].join('\n')).join('\n\n'));
    },
  })],
};
