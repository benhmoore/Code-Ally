/** Something to put in the prompt at the cursor. */
import { classifyPath } from '../utils/pathUtils.js';

export type CompletionType = 'command' | 'file' | 'directory' | 'option';

/** Which paths an argument can be. */
export type PathArgument = 'any' | 'directory';

export interface Completion {
  value: string;
  /** What the list shows, if not the value. */
  label?: string;
  description?: string;
  type: CompletionType;
  insertText?: string; // Text to insert (if different from value)
  currentValue?: string; // Current value for config options (displayed dimly)
  /** Nothing has to follow it, so Enter can send it as it is. */
  complete?: boolean;
  /** The part of the input it replaces. The prefix that selects a mode is never in it. */
  replaceStart: number;
  replaceEnd: number;
  /** The inserted value is an unfinished prefix (for example a directory or `key=`). */
  continueInput?: boolean;
  /** What is typed is valid as it stands, so Enter uses that rather than this suggestion. */
  settled?: boolean;
}

/** A completion of the word at the cursor, unless it says otherwise. */
export type Suggestion = Omit<Completion, 'replaceStart' | 'replaceEnd'> & Partial<Pick<Completion, 'replaceStart' | 'replaceEnd'>>;

/** Leave Enter to the typed path once that is one the argument can be. */
export function settle(suggestions: Suggestion[], typed: string, accepts: PathArgument = 'any'): Suggestion[] {
  const kind = typed && classifyPath(typed);
  return kind && (accepts === 'any' || kind === accepts)
    ? suggestions.map(suggestion => ({ ...suggestion, settled: true })) : suggestions;
}

/** The text with a suggestion in place of what it completes, ready for the next word unless there is more to add. */
export function applyCompletion(text: string, completion: Completion, separate: boolean): { text: string; cursor: number } {
  const { replaceStart, replaceEnd, insertText = completion.value } = completion;
  const after = text.slice(replaceEnd);
  const inserted = separate && !completion.continueInput && !/^\s/.test(after) ? `${insertText} ` : insertText;
  return { text: text.slice(0, replaceStart) + inserted + after, cursor: replaceStart + inserted.length };
}
