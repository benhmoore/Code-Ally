/** What commands and the terminal say to each other about something to open, read or agree to. */
import type { ModelRole } from '@config/modelConnections.js';
import type { FileDiff } from '@utils/diffUtils.js';

/** The surfaces a command or key can open. */
export type SurfaceRequest =
  | { kind: 'sessions' }
  | { kind: 'model'; role: ModelRole }
  | { kind: 'connections'; add?: boolean }
  | { kind: 'config' }
  | { kind: 'mcp'; add?: boolean }
  | { kind: 'marketplace' }
  | { kind: 'skills' }
  | { kind: 'memory' }
  | { kind: 'todos' }
  | { kind: 'processes' }
  | { kind: 'schedules' }
  | { kind: 'objectives' }
  | { kind: 'prompts' }
  | { kind: 'newPrompt' }
  /** Omit the id for a new prompt, which can start from some text. */
  | { kind: 'promptEditor'; id?: string; content?: string }
  | { kind: 'rewind' }
  | { kind: 'undo' }
  | { kind: 'setup' }
  | { kind: 'project' }
  | { kind: 'projectInstructions' }
  | { kind: 'profileInstructions' }
  | { kind: 'diagnostics' }
  | { kind: 'help' };

/** Things with what there is to say about each, below a heading. */
export interface ReportSection {
  title: string;
  rows: readonly { label: string; value: string }[];
}

/** `text` is shown as it is written; `markdown` is formatted. */
export type ReportBody = { text: string } | { markdown: string } | { sections: readonly ReportSection[] } | { diffs: readonly FileDiff[] };

/** What someone reads before something that is hard to reverse or leaves the machine. */
export interface Question {
  /** `Delete prompt "Release notes"?` */
  question: string;
  /** What it does, in one sentence. */
  effect: string;
  /** Repeats the verb of the question. */
  verb: string;
  details?: ReportBody;
}
