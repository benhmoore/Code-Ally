import { applyCompletion, type Completion } from '@services/completion.js';

export type CompletionKey = 'enter' | 'tab';

/**
 * What a key does with a suggestion: the one policy for the keys and the hints.
 * Enter may run a complete slash command, or leave what is typed alone when
 * that is already valid, or is the suggestion itself. Tab always completes.
 * `chosen` is a suggestion the user went to with the arrows, which says that it
 * is meant.
 */
export function completionEffect(completion: Completion, key: CompletionKey, chosen: boolean, typed: string): 'send' | 'run' | 'insert' {
  if (key === 'tab') return 'insert';
  if (completion.settled && !chosen) return 'send';
  if (completion.complete) return 'run';
  return applyCompletion(typed, completion, false).text.trimEnd() === typed.trimEnd() ? 'send' : 'insert';
}
