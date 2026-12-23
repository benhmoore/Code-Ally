/** Write a saved prompt, or change one. */
import { formatError } from '@utils/errorUtils.js';
import { textOf } from '../pages/formState.js';
import { page, type PageSource } from '../pages/page.js';
import type { SurfaceContext } from './context.js';

export interface PromptEditorOptions {
  /** Omit for a new prompt, which can start from some text. */
  id?: string;
  content?: string;
  /** `root` where there is a library to go back to. */
  done?: 'root' | 'close';
}

export const promptEditorPage = (
  { registry }: Pick<SurfaceContext, 'registry'>,
  { id, content, done = 'close' }: PromptEditorOptions,
): PageSource => page('prompt', async () => {
  const library = registry.getRequired('prompt_library_manager');
  const saved = id === undefined ? undefined : await library.getPrompt(id);
  if (id !== undefined && !saved) throw new Error('It no longer exists');
  return {
    kind: 'form',
    title: saved ? 'Edit prompt' : 'New prompt',
    layout: 'stack',
    fields: [
      { kind: 'text', id: 'title', label: 'Title', example: 'Release notes', initial: saved?.title },
      { kind: 'text', id: 'content', label: 'Content', example: 'Write release notes for the changes since the last tag', multiline: true, initial: saved?.content ?? content },
      { kind: 'text', id: 'tags', label: 'Tags', hint: 'Separated by commas', optional: true, initial: saved?.tags?.join(', ') },
    ],
    submit: { label: 'save', run: async values => {
      const prompt = {
        title: textOf(values, 'title'), content: textOf(values, 'content'),
        tags: textOf(values, 'tags').split(',').map(tag => tag.trim()).filter(Boolean),
      };
      try {
        const { id: written } = saved
          ? await library.updatePrompt(saved.id, prompt)
          : await library.addPrompt(prompt.title, prompt.content, prompt.tags);
        return { to: done, notice: `${saved ? 'Updated' : 'Saved'} ${prompt.title}`, select: written };
      } catch (error) {
        throw new Error(`The prompt was not saved: ${formatError(error)}`, { cause: error });
      }
    } },
  };
});
