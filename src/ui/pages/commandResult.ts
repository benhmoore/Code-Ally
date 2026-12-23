/** Commands that a page runs: where their result leads, and what they ask first. */
import type { CommandResult } from '@agent/commands/CommandResult.js';
import { unchanged } from './confirmation.js';
import type { Confirmation, Next } from './page.js';

export type Destination = 'stay' | 'back' | 'root' | 'close';

/** Where a surface goes with the result of a command it ran. An error stays on the page that asked. */
export function nextFrom(result: CommandResult, to: Destination, title?: string): Next {
  switch (result.kind) {
    case 'none': return { to };
    case 'notice': return { to, notice: result.text };
    case 'error': throw new Error(result.message);
    case 'open': return { to: 'surface', surface: result.surface };
    // It takes the place of the question that led to it, but not of a list to go back to.
    case 'report': return { to: 'report', markdown: result.markdown, title, replace: to !== 'stay' };
    default: throw new Error(`A page cannot ${result.kind}`);
  }
}

/** The question of a command. Once someone agrees it is asked again, and has to be the one they read. */
export const confirmationOf = (
  { question }: Extract<CommandResult, { kind: 'confirm' }>,
  again: () => Promise<CommandResult>,
  to: Destination,
): Confirmation => ({
  ...question,
  run: async () => {
    const asked = await again();
    if (asked.kind !== 'confirm') return nextFrom(asked, to);
    unchanged(question, asked.question);
    // The row says only `Install`, and the question what that was about.
    return nextFrom(await asked.act(), to, question.question.replace(/\?$/, ''));
  },
});
