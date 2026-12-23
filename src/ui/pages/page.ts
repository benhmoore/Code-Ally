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
  fields: readonly Field[];
  /** `stack` shows every field at once, `steps` one after another. */
  layout: 'stack' | 'steps';
  submit: Verb<Values>;
}
export type Page = ListPage | ReportPage | FormPage;

interface FieldBase {
  id: string;
  /** What to enter, or the whole question. Not repeated when it is the title. */
  label: string;
  /** A short name for the step, when the label is a question. */
  step?: string;
  /** To read first. Shown in full, above the label. */
  text?: string;
  /** Below the value. An error takes its place until it is fixed. */
  hint?: string;
  optional?: boolean;
}
export interface TextField extends FieldBase {
  kind: 'text';
  /** The value as it is stored, not as it is shown elsewhere. */
  initial?: string;
  placeholder?: string;
  multiline?: boolean;
  secret?: boolean;
  /** Why a value cannot be used. Not asked about an empty one. */
  validate?(text: string): string | undefined;
}
export interface ChoiceField extends FieldBase {
  kind: 'choice';
  options: readonly Option[];
  many?: boolean;
  /** Take an answer that is not among the options. */
  custom?: boolean;
  /** Chosen until something else is. */
  initial?: readonly string[];
}
export type Field = TextField | ChoiceField;

export interface Option {
  id: string;
  label: string;
  detail?: string;
}

/** What was entered, by field id. A custom answer is beside the chosen ids, never one of them. */
export type Value = { text: string } | { chosen: readonly string[]; custom?: string };
export type Values = Readonly<Record<string, Value>>;

export interface PageSource {
  /** What is read, such as `saved sessions`, for while it loads and when it cannot be. */
  readonly subject: string;
  /** Return the page itself when nothing has to be waited for. */
  load(signal: AbortSignal): Page | Promise<Page>;
  /** Re-read when the data changes. The selection is kept by row id. */
  subscribe?(changed: () => void): () => void;
  /** A surface inside another one starts here: `root` returns to this page, and `close` leaves it. */
  readonly root?: boolean;
  /** Asked before Esc closes a surface that started here, if there is something to know. */
  leaving?(): Question | undefined;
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
  /** What to show while it takes time, such as `Connecting`. Otherwise it is what was chosen. */
  progress?: string;
  run(value: T, signal: AbortSignal): Promise<Next>;
}

/** Where a finished action leads. */
export type Next = {
  notice?: string;
  /** What needs more attention than a notice, which is short and soon gone. It joins the conversation. */
  remark?: string;
} & (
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
export interface Confirmation extends Question, Pick<Verb<void>, 'abortable' | 'progress'> {
  run(signal: AbortSignal): Promise<Next>;
}

/** A page that needs no reading, or one that is built when it is opened. */
export const page = (subject: string, load: PageSource['load']): PageSource => ({ subject, load });

/** Another surface as a page of this one, so that Esc comes back here. */
export const nested = (source: PageSource): PageSource => ({ ...source, root: true });
