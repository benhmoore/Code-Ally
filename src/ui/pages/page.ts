/**
 * What a surface shows, as data. `PageView` draws every page and owns its keys;
 * a page says only what there is to read and what its rows do.
 */
import type { ModelRole } from '@config/modelConnections.js';
import type { FileDiff } from '../components/DiffDisplay.js';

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
  | { kind: 'help' }
  | { kind: 'confirm'; confirmation: Confirmation };

export interface Fact {
  label: string;
  value: string;
}

/** `text` is shown as it is written; `markdown` is formatted. */
export type ReportBody = { text: string } | { markdown: string } | { diffs: readonly FileDiff[] };

interface PageBase {
  title: string;
  /** Beside the title. */
  meta?: string;
  /** Stays in view: safety and effects are written here. */
  text?: string;
  facts?: readonly Fact[];
}

export interface ListPage extends PageBase {
  kind: 'list';
  rows: readonly Row[];
  /** The row to start on; the first one unless given. */
  selected?: string;
  /** What to say when there are no rows. */
  empty?: string;
}
export interface ReportPage extends PageBase {
  kind: 'report';
  body: ReportBody;
  /** Stay on screen while the body scrolls. */
  rows?: readonly Row[];
}
export interface FormPage extends PageBase {
  kind: 'form';
  field: TextField;
  submit: Verb<string>;
}
export type Page = ListPage | ReportPage | FormPage;

export interface TextField {
  initial?: string;
  placeholder?: string;
  secret?: boolean;
}

export interface PageSource {
  /** What is read, such as `saved sessions`, for while it loads and when it cannot be. */
  readonly subject: string;
  /** Return the page itself when nothing has to be waited for. */
  load(signal: AbortSignal): Page | Promise<Page>;
  /** Re-read when the data changes. The selection is kept by row id. */
  subscribe?(changed: () => void): () => void;
  /** A surface inside another one starts here: `root` returns to this page, and `close` leaves it. */
  readonly root?: boolean;
}

export interface Row {
  id: string;
  label: string;
  /** Beside the label. */
  meta?: string;
  /** Below the list while the row is selected. */
  detail?: string;
  current?: boolean;
  danger?: boolean;
  /** Why the row cannot be used. The arrows skip it. */
  unavailable?: string;
  open?: { verb: string; page: PageSource };
  run?: Verb<void>;
}

export interface Verb<T> {
  /** Lower case, for the footer. */
  label: string;
  /**
   * It stops when the signal aborts, so Esc cancels it. Anything else finishes
   * once started: Esc leaves it running, and the result is reported all the same.
   */
  abortable?: boolean;
  run(value: T, signal: AbortSignal): Promise<Next>;
}

/** Where a finished action leads. */
export type Next = { notice?: string } & (
  | { to: 'stay' | 'root' | 'close'; select?: string }
  /** One page back, unless there were more steps to get here. */
  | { to: 'back'; steps?: number; select?: string }
  | { to: 'page'; page: PageSource; replace?: boolean }
  /** Something to read. It joins the conversation when the page that asked is gone. */
  | { to: 'report'; markdown: string; replace?: boolean }
  | { to: 'surface'; surface: SurfaceRequest }
);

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
export interface Confirmation extends Question {
  run(signal: AbortSignal): Promise<Next>;
}

/** A page that needs no reading, or one that is built when it is opened. */
export const page = (subject: string, load: PageSource['load']): PageSource => ({ subject, load });

/** Another surface as a page of this one, so that Esc comes back here. */
export const nested = (source: PageSource): PageSource => ({ ...source, root: true });
