import { isSubmittedPrompt } from '@services/conversationBounds.js';
import { plural } from '@utils/format.js';
import { formatDateTime } from '@utils/time.js';
import { ask, failure, notice, open, report } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const libraryOf = (context: CommandContext) => service(context, 'prompt_library_manager', 'Prompt storage');
const missing = (id: string) => failure(`No saved prompt "${id}". Use /prompt to choose one.`);
const ID = { name: 'id', complete: 'prompt' } as const;

export const promptCommand: CommandSpec = {
  name: 'prompt',
  description: 'Use and manage saved prompts',
  category: 'Prompts',
  scope: 'primary-conversation',
  actions: [
    action({
      description: 'Choose a saved prompt, or put one in the input',
      args: [{ ...ID, optional: true }],
      async run({ id }, context) {
        if (!id) return open({ kind: 'prompts' });
        const prompt = await libraryOf(context).getPrompt(id);
        return prompt ? { kind: 'insert', text: prompt.content } : missing(id);
      },
    }),
    action({
      name: 'list',
      description: 'List the saved prompts',
      async run(_, context) {
        const prompts = await libraryOf(context).getPrompts();
        if (!prompts.length) return report('No saved prompts. Use `/prompt add` to write one.');
        return report([
          '| ID | Title | Tags | Created |',
          '|----|-------|------|---------|',
          ...prompts.map(({ id, title, tags, createdAt }) =>
            `| \`${id}\` | ${title} | ${tags?.join(', ') || '-'} | ${formatDateTime(createdAt)} |`),
        ].join('\n'));
      },
    }),
    action({
      name: 'add',
      description: 'Save a new prompt',
      // Most prompts worth saving were already sent once.
      run: (_, { route }) => open({ kind: route.agent.getMessages().some(isSubmittedPrompt) ? 'newPrompt' : 'promptEditor' }),
    }),
    action({
      name: 'edit',
      description: 'Edit a prompt',
      args: [ID],
      run: async ({ id }, context) => await libraryOf(context).getPrompt(id) ? open({ kind: 'promptEditor', id }) : missing(id),
    }),
    action({
      name: 'remove',
      description: 'Remove a prompt',
      args: [ID],
      async run({ id }, context) {
        const library = libraryOf(context);
        const prompt = await library.getPrompt(id);
        if (!prompt) return missing(id);
        return ask({
          question: `Remove prompt "${prompt.title}"?`, effect: 'It cannot be recovered.', verb: 'Remove',
        }, async () => {
          await library.deletePrompt(id);
          return notice(`Removed prompt "${prompt.title}"`);
        });
      },
    }),
    action({
      name: 'clear',
      description: 'Remove all prompts',
      async run(_, context) {
        const library = libraryOf(context);
        const { length } = await library.getPrompts();
        if (!length) return notice('There are no saved prompts');
        return ask({
          question: `Remove all ${plural(length, 'saved prompt')}?`, effect: 'They cannot be recovered.', verb: 'Remove',
        }, async () => {
          await library.clearAllPrompts();
          return notice(`Removed ${plural(length, 'saved prompt')}`);
        });
      },
    }),
  ],
};
