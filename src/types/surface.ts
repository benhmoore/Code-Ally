/** What commands and the terminal say to each other about something to open, read or agree to. */
import type { ModelRole } from '@config/modelConnections.js';
import type { FileDiff } from '@utils/diffUtils.js';

export type UsagePeriod = 'session' | 'today' | 'week' | 'month' | 'all';

/** The surfaces a command or key can open. */
export type SurfaceRequest =
  | { kind: 'usage'; period?: UsagePeriod }
  | { kind: 'sessions' }
  | { kind: 'model'; role: ModelRole }
  | { kind: 'connections'; add?: boolean }
  | { kind: 'config' }
  | { kind: 'mcp'; add?: boolean }
  | { kind: 'skills' }
  | { kind: 'memory' }
  | { kind: 'todos' }
  | { kind: 'processes' }
  | { kind: 'rewind' }
  | { kind: 'undo' }
  | { kind: 'setup' }
  | { kind: 'project' }
  | { kind: 'projectInstructions' }
  | { kind: 'instructions' }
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
  /** `Remove memory "release-steps"?` */
  question: string;
  /** What it does, in one sentence. */
  effect: string;
  /** Repeats the verb of the question. */
  verb: string;
  /** Something is lost, deleted or stopped. The answer is then shown in red. */
  danger: boolean;
  details?: ReportBody;
}
