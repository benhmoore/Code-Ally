import { isSubmittedPrompt, withSubmittedContent } from '@services/conversationBounds.js';
import { promptCommand } from '@agent/commands/PromptCommand.js';
import type { PromptInfo } from '@services/PromptLibraryManager.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { formatMessageTime, formatRelativeTime } from '../utils/timeUtils.js';
import { runCommand, type SurfaceContext } from './context.js';
import { promptEditorPage } from './promptEditor.js';

export const promptsPage = (context: SurfaceContext): PageSource => page('saved prompts', async () => {
  const manager = context.registry.getRequired('prompt_library_manager');
  if (!manager) throw new Error('Prompt storage is unavailable');
  const prompts = await manager.getPrompts();
  const rows: Row[] = prompts.map(prompt => ({
    id: prompt.id,
    label: prompt.title || 'Untitled prompt',
    meta: [formatRelativeTime(prompt.createdAt), prompt.tags?.join(', ')].filter(Boolean).join(' · '),
    detail: prompt.content,
    open: { verb: 'open', page: promptPage(context, prompt) },
  }));
  rows.push({ id: 'new', label: 'New prompt…', open: { verb: 'write', page: newPromptPage(context, 'root') } });
  if (prompts.length > 1) rows.push({
    id: 'clear', label: 'Remove all prompts…', danger: true,
    run: { label: 'review', run: () => runCommand(context.registry, promptCommand, 'clear', {}, 'root') },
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
    { id: 'edit', label: 'Edit', open: { verb: 'edit', page: promptEditorPage({ registry }, { id: prompt.id, done: 'root' }) } },
    { id: 'remove', label: 'Remove…', danger: true,
      run: { label: 'review', run: () => runCommand(registry, promptCommand, 'remove', { id: prompt.id }, 'root') } },
  ],
}));

/** Most prompts worth saving were already sent once. */
export const newPromptPage = ({ registry, agent }: SurfaceContext, done: 'root' | 'close' = 'close'): PageSource => page('messages', () => {
  const edit = (id: string, label: string, content?: string, detail?: string): Row => ({
    id, label, detail, open: { verb: 'use', page: promptEditorPage({ registry }, { content, done }) },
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
