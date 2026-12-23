/** What Ally remembers about this project. It is kept in the data folder, apart from ALLY.md. */
import { displayPath } from '@utils/pathUtils.js';
import { ask, failure, notice, open, report } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const memoryOf = (context: CommandContext) => service(context, 'memory_service', 'Project memory');
const NAME = { name: 'name', complete: 'memory' } as const;
const missing = (name: string) => failure(`No memory "${name}". Use /memory list to see them.`);

export const memoryCommand: CommandSpec = {
  name: 'memory',
  description: 'See and manage what Ally remembers about this project',
  category: 'Memory',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'memory' }) }),
    action({
      name: 'list',
      description: 'List every memory',
      async run(_, context) {
        const memory = memoryOf(context);
        const records = await memory.list();
        if (!records.length) return report('No memories yet. Ally saves them as it learns about this project.');
        const types = [...new Set(records.map(({ type }) => type))];
        return report([
          ...types.flatMap(type => [
            `**${type}**`,
            ...records.filter(record => record.type === type).map(({ name, description }) => `- \`${name}\` ${description}`),
            '',
          ]),
          `Saved in ${displayPath(memory.getMemoryDir())}`,
        ].join('\n'));
      },
    }),
    action({
      name: 'show',
      description: 'Read a memory',
      args: [NAME],
      async run({ name }, context) {
        const [record] = await memoryOf(context).recall({ name });
        return record ? report(`**${record.name}** (${record.type})\n\n${record.description}\n\n${record.body}`) : missing(name);
      },
    }),
    action({
      name: 'remove',
      description: 'Remove a memory',
      args: [NAME],
      async run({ name }, context) {
        const memory = memoryOf(context);
        const [record] = await memory.recall({ name });
        if (!record) return missing(name);
        return ask({
          question: `Remove memory "${name}"?`,
          effect: 'Ally will no longer know this in new conversations.',
          verb: 'Remove',
          danger: true,
          details: { markdown: [record.description, record.body].filter(Boolean).join('\n\n') },
        }, async () => await memory.delete(name) ? notice(`Removed ${name}`) : missing(name));
      },
    }),
  ],
};
