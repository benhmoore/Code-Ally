/** What a command did, for the terminal to show. A command never draws and never opens a surface itself. */
import { unchanged } from '@ui/pages/confirmation.js';
import type { Confirmation, Next, Question, SurfaceRequest } from '@ui/pages/page.js';

export type CommandResult =
  /** The change can be seen where it was made. */
  | { kind: 'none' }
  /** A few words that the action succeeded. */
  | { kind: 'notice'; text: string }
  /** Something to read. It joins the conversation under the command. */
  | { kind: 'report'; markdown: string }
  /** With the usage when it was not typed the way it has to be. */
  | { kind: 'error'; message: string; usage?: string }
  /** It is hard to reverse, so someone has to agree first. */
  | { kind: 'confirm'; question: Question; act(): Promise<CommandResult> }
  | { kind: 'open'; surface: SurfaceRequest }
  /** Continue a saved session in this conversation. */
  | { kind: 'resume'; sessionId: string }
  /** Put text in the prompt, for the user to edit and send. */
  | { kind: 'insert'; text: string }
  /** Send a prompt of its own. The conversation shows the command. */
  | { kind: 'submit'; prompt: string; allowedTools: readonly string[] }
  | { kind: 'exit' };

export const done: CommandResult = { kind: 'none' };
export const notice = (text: string): CommandResult => ({ kind: 'notice', text });
export const report = (markdown: string): CommandResult => ({ kind: 'report', markdown });
export const failure = (message: string, usage?: string): CommandResult => ({ kind: 'error', message, ...(usage && { usage }) });
export const open = (surface: SurfaceRequest): CommandResult => ({ kind: 'open', surface });
/** Ask before an action that is hard to reverse, once everything it needs is known to be there. */
export const ask = (question: Question, act: () => Promise<CommandResult>): CommandResult => ({ kind: 'confirm', question, act });

export type Destination = 'stay' | 'back' | 'root' | 'close';

/** Where a surface goes with the result of a command it ran. An error stays on the page that asked. */
export function nextFrom(result: CommandResult, to: Destination): Next {
  switch (result.kind) {
    case 'none': return { to };
    case 'notice': return { to, notice: result.text };
    case 'error': throw new Error(result.message);
    case 'open': return { to: 'surface', surface: result.surface };
    // It takes the place of the question that led to it, but not of a list to go back to.
    case 'report': return { to: 'report', markdown: result.markdown, replace: to !== 'stay' };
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
    return nextFrom(await asked.act(), to);
  },
});
