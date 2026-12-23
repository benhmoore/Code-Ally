/** What a command did, for the terminal to show. A command never draws and never opens a surface itself. */
import { page, type Confirmation, type Next, type SurfaceRequest } from '@ui/pages/page.js';

export type CommandResult =
  /** The change can be seen where it was made. */
  | { kind: 'none' }
  /** A few words that the action succeeded. */
  | { kind: 'notice'; text: string }
  /** Something to read. It joins the conversation under the command. */
  | { kind: 'report'; markdown: string }
  | { kind: 'error'; message: string }
  /** It is hard to reverse, so someone has to agree first. */
  | { kind: 'confirm'; confirmation: Confirmation }
  | { kind: 'open'; surface: SurfaceRequest }
  /** Continue a saved session in this conversation. */
  | { kind: 'resume'; sessionId: string }
  /** Put text in the prompt, for the user to edit and send. */
  | { kind: 'insert'; text: string };

export const done: CommandResult = { kind: 'none' };
export const notice = (text: string): CommandResult => ({ kind: 'notice', text });
export const report = (markdown: string): CommandResult => ({ kind: 'report', markdown });
export const failure = (message: string): CommandResult => ({ kind: 'error', message });
export const open = (surface: SurfaceRequest): CommandResult => ({ kind: 'open', surface });

/** Where a surface goes with the result of a command it ran. An error stays on the page that asked. */
export function nextFrom(result: CommandResult, to: 'stay' | 'back' | 'root' | 'close', select?: string): Next {
  switch (result.kind) {
    case 'none': return { to, select };
    case 'notice': return { to, select, notice: result.text };
    case 'error': throw new Error(result.message);
    case 'open': return { to: 'surface', surface: result.surface };
    case 'confirm':
    case 'resume':
    case 'insert':
      throw new Error(`A page cannot ${result.kind}`);
    case 'report':
      return {
        to: 'page',
        // It takes the place of the question that led to it, but not of a list to go back to.
        replace: to !== 'stay',
        page: page('result', () => ({ kind: 'report', title: 'Result', body: { markdown: result.markdown } })),
      };
  }
}
