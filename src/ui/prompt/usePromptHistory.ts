/** Earlier prompts, with the draft as the newest of them. */
import { useState } from 'react';
import type { CommandHistory } from '@services/CommandHistory.js';
import { edit, type EditorState } from './editor.js';

interface Recall {
  index: number;
  text: string;
  /** What was being written before. */
  draft: EditorState;
}

export function usePromptHistory(history: CommandHistory | undefined, current: EditorState, onChange: (next: EditorState) => void) {
  const [state, setState] = useState<Recall>();
  // Nothing was being written and what was recalled is gone, so it starts over.
  const recall = state && (current.text || state.draft.text) ? state : undefined;
  const edited = recall !== undefined && current.text !== recall.text;

  const show = (index: number, text: string): void => {
    const draft = recall?.draft ?? current;
    // Undo leads back to the draft, by way of a recalled prompt only if that was edited.
    onChange(edit(edited ? current : draft, { type: 'replace', text }));
    setState({ index, text, draft });
  };
  const older = (): void => {
    const entry = history?.getPrevious(recall?.index ?? -1);
    if (entry) show(entry.index, entry.command);
  };
  /** False when the draft is showing. */
  const newer = (): boolean => {
    if (!recall) return false;
    const entry = history?.getNext(recall.index);
    if (entry) {
      show(entry.index, entry.command);
      return true;
    }
    onChange(edited ? edit(current, { type: 'replace', text: recall.draft.text, cursor: recall.draft.cursor }) : recall.draft);
    setState(undefined);
    return true;
  };
  /** Leave the history. Returns the draft that was set aside for it. */
  const leave = (): EditorState | undefined => {
    setState(undefined);
    return recall?.draft;
  };
  return { older, newer, leave, /** A recalled prompt is showing as it was sent. */ untouched: recall !== undefined && !edited };
}
