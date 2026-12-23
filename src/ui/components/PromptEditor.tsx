/** Write a new saved prompt, or change one. */
import React, { useEffect, useRef, useState } from 'react';
import type { PromptLibraryManager } from '@services/PromptLibraryManager.js';
import { formatError } from '@utils/errorUtils.js';
import type { PageHost } from '../pages/pageStack.js';
import { PromptAddWizard } from './PromptAddWizard.js';

interface PromptEditorProps extends PageHost {
  library: PromptLibraryManager;
  /** Omit for a new prompt. */
  id?: string;
  /** What a new prompt starts with. */
  content?: string;
}

export function PromptEditor({ library, id, content = '', close, notify }: PromptEditorProps) {
  const [draft, setDraft] = useState(id === undefined ? { title: '', content, tags: '' } : undefined);
  const [focusedField, setFocusedField] = useState<'title' | 'content' | 'tags'>('title');
  const saving = useRef(false);
  const host = useRef({ close, notify });
  host.current = { close, notify };

  useEffect(() => {
    if (id === undefined) return;
    let current = true;
    const fail = (reason: string) => {
      if (!current) return;
      host.current.close();
      host.current.notify(`Cannot edit the prompt: ${reason}`, { failed: true });
    };
    library.getPrompt(id).then(
      prompt => {
        if (!prompt) fail('it no longer exists');
        else if (current) setDraft({ title: prompt.title, content: prompt.content, tags: prompt.tags?.join(', ') ?? '' });
      },
      error => fail(formatError(error))
    );
    return () => { current = false; };
  }, [library, id]);

  if (!draft) return null;
  const save = async () => {
    const title = draft.title.trim();
    if (saving.current || !title || !draft.content.trim()) return;
    saving.current = true;
    const tags = draft.tags.split(',').map(tag => tag.trim()).filter(Boolean);
    try {
      if (id === undefined) await library.addPrompt(title, draft.content, tags);
      else await library.updatePrompt(id, { title, content: draft.content, tags });
      close();
      notify(id === undefined ? `Saved ${title}` : `Updated ${title}`);
    } catch (error) {
      // The form stays open, with everything that was written.
      notify(`The prompt was not saved: ${formatError(error)}`, { failed: true });
    } finally {
      saving.current = false;
    }
  };
  return (
    <PromptAddWizard {...draft} editing={id !== undefined} focusedField={focusedField}
      onFieldChange={(field, value) => setDraft(previous => previous && { ...previous, [field]: value })}
      onFieldFocus={setFocusedField} onSubmit={() => void save()} onCancel={close}/>
  );
}
