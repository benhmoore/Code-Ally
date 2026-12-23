import { isSubmittedPrompt, withSubmittedContent } from '@services/conversationBounds.js';
import { PromptCommand } from '@agent/commands/PromptCommand.js';
import type { PromptInfo } from '@services/PromptLibraryManager.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { formatMessageTime, formatRelativeTime } from '../utils/timeUtils.js';
import { runCommand, type SurfaceContext } from './context.js';

export const promptsPage = (context: SurfaceContext): PageSource => page('saved prompts', async () => {
  const manager = context.registry.getPromptLibraryManager();
  if (!manager) throw new Error('Prompt storage is unavailable');
  const prompts = await manager.getPrompts();
  const rows: Row[] = prompts.map(prompt => ({
    id: prompt.id,
    label: prompt.title || 'Untitled prompt',
    meta: [formatRelativeTime(prompt.createdAt), prompt.tags?.join(', ')].filter(Boolean).join(' · '),
    detail: prompt.content,
    open: { verb: 'open', page: promptPage(context, prompt) },
  }));
  rows.push({ id: 'new', label: 'New prompt…', run: { label: 'write', run: async () => ({ to: 'surface', surface: { kind: 'newPrompt' } }) } });
  if (prompts.length > 1) rows.push({
    id: 'clear', label: 'Delete all prompts…', danger: true,
    open: { verb: 'review', page: confirm({
      question: `Delete all ${plural(prompts.length, 'saved prompt')}?`,
      effect: 'They cannot be recovered.',
      verb: 'Delete',
      run: () => runCommand(new PromptCommand(), context.registry, ['clear'], 'root'),
    }) },
  });
  return { kind: 'list', title: 'Prompt library', text: prompts.length ? undefined : 'No saved prompts yet.', rows };
});

const promptPage = ({ registry, insert }: SurfaceContext, prompt: PromptInfo): PageSource => page('prompt', () => ({
  kind: 'report',
  title: prompt.title || 'Untitled prompt',
  meta: prompt.tags?.join(', '),
  body: { text: prompt.content },
  rows: [
    { id: 'insert', label: 'Insert into the prompt', run: { label: 'insert', run: async () => {
      insert(prompt.content);
      return { to: 'close' };
    } } },
    { id: 'edit', label: 'Edit', run: { label: 'edit', run: async () =>
      ({ to: 'surface', surface: { kind: 'promptEditor', id: prompt.id } }) } },
    { id: 'delete', label: 'Delete', danger: true, open: { verb: 'review', page: confirm({
      question: `Delete prompt "${prompt.title}"?`,
      effect: 'It cannot be recovered.',
      verb: 'Delete',
      run: () => runCommand(new PromptCommand(), registry, ['delete', prompt.id], 'root'),
    }) } },
  ],
}));

/** Most prompts worth saving were already sent once. */
export const newPromptPage = ({ agent }: SurfaceContext): PageSource => page('messages', () => {
  const edit = (id: string, label: string, content?: string, detail?: string): Row => ({
    id, label, detail,
    run: { label: 'use', run: async () => ({ to: 'surface', surface: { kind: 'promptEditor', content } }) },
  });
  const sent = agent.getMessages().filter(isSubmittedPrompt).map(withSubmittedContent).reverse();
  return {
    kind: 'list',
    title: 'New prompt',
    text: 'Write one, or start from a message you sent.',
    rows: [
      edit('empty', 'Write a new prompt'),
      ...sent.map((message, index) => edit(
        String(index),
        `${formatMessageTime(message.timestamp)} · ${message.content || 'Empty message'}`,
        message.content,
      )),
    ],
  };
});
