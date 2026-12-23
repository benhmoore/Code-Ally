/** What is being written in each conversation. Kept outside React, so that a key draws only the prompt again. */
import { useCallback, useSyncExternalStore } from 'react';
import { edit, EMPTY_EDITOR, type EditorState } from './editor.js';

const MAIN = 'main';

export class Drafts {
  private readonly texts = new Map<string, EditorState>();
  private readonly listeners = new Set<() => void>();
  private inserted?: string;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Each conversation has a draft of its own, with its own undo. */
  get(id: string): EditorState {
    return this.texts.get(id) ?? EMPTY_EDITOR;
  }

  set(id: string, draft: EditorState): void {
    this.texts.set(id, draft);
    this.listeners.forEach(listener => listener());
  }

  /** Undo brings back what was there. */
  replace(id: string, text: string): void {
    this.set(id, edit(this.get(id), { type: 'replace', text }));
  }

  append(id: string, text: string): void {
    this.replace(id, [this.get(id).text, text].filter(Boolean).join('\n'));
  }

  /** Put a text in the prompt of the main conversation, such as a saved prompt or one that was taken back. */
  insert(text: string): void {
    this.inserted = text;
    this.replace(MAIN, text);
  }

  /** Whether the text was put there and is not edited yet. */
  isInserted(id: string): boolean {
    const { text } = this.get(id);
    return text !== '' && text === this.inserted;
  }
}

export function useDraft(drafts: Drafts, id: string): EditorState {
  const read = useCallback(() => drafts.get(id), [drafts, id]);
  return useSyncExternalStore(drafts.subscribe, read, read);
}

export function useIsEmpty(drafts: Drafts, id: string): boolean {
  const read = useCallback(() => drafts.get(id).text === '', [drafts, id]);
  return useSyncExternalStore(drafts.subscribe, read, read);
}
