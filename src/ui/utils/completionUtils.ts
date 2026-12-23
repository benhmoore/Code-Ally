import type { Completion } from '@services/CompletionProvider.js';

export type CompletionKey = 'enter' | 'tab';

/**
 * What a key does with a suggestion: the one policy for the keys and the hints.
 * Enter may run a complete slash command, or leave what is typed alone when
 * that is already valid. Tab always completes. `chosen` is a suggestion the
 * user went to with the arrows, which says that it is meant.
 */
export function completionEffect(completion: Completion, key: CompletionKey, chosen: boolean): 'send' | 'run' | 'insert' {
  if (key === 'tab') return 'insert';
  if (completion.settled && !chosen) return 'send';
  return completion.type === 'command' && !completion.destructive && completion.enterBehavior !== 'insert' ? 'run' : 'insert';
}

/** The text with a suggestion in place of what it completes, ready for the next word unless there is more to add. */
export function applyCompletion(text: string, completion: Completion, separate: boolean): { text: string; cursor: number } {
  const { replaceStart, replaceEnd, insertText = completion.value } = completion;
  const after = text.slice(replaceEnd);
  const inserted = separate && !completion.continueInput && !/^\s/.test(after) ? `${insertText} ` : insertText;
  return { text: text.slice(0, replaceStart) + inserted + after, cursor: replaceStart + inserted.length };
}
