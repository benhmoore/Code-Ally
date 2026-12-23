/** The prompt with a draft of its own, for tests of what is around it. */
import React, { useState } from 'react';
import { Composer, type ComposerProps } from '../../../prompt/Composer.js';
import { editorState } from '../../../prompt/editor.js';
import { TextInput } from '../../../prompt/TextInput.js';

interface PromptProps extends Partial<Omit<ComposerProps, 'draft' | 'onDraftChange' | 'onSubmit'>> {
  text?: string;
  onSubmit?: (text: string) => void;
}

export function Prompt({ text = '', onSubmit, ...props }: PromptProps) {
  const [draft, setDraft] = useState(() => editorState(text));
  return <Composer {...props} draft={draft} onDraftChange={setDraft} onSubmit={(_intent, prompt) => { onSubmit?.(prompt.text); return true; }}/>;
}

export function Field({ text = '' }: { text?: string }) {
  const [value, setValue] = useState(() => editorState(text));
  return <TextInput value={value} onChange={setValue} onSubmit={() => {}}/>;
}
