/**
 * What a surface shows, as data. `PageView` draws every page and owns its keys;
 * a page says only what there is to read and what its rows do.
 */
import type { Facts } from '@utils/format.js';
import type { Question, ReportBody, SurfaceRequest } from '@shared/surface.js';

/** What the terminal opens: a surface by name, or a page of its own, such as a question. */
export type OpenRequest = SurfaceRequest | { kind: 'page'; page: PageSource };

export interface Fact {
  label: string;
  value: string;
}

interface PageBase {
  title: string;
  /** Beside the title. */
  meta?: string;
  /** Stays in view: safety and effects are written here. */
  text?: string;
  facts?: readonly Fact[];
  /** The row to start on; the current one unless given, or else the first. */
  selected?: string;
}

export interface ListPage extends PageBase {
  kind: 'list';
  /** What there is. It is counted, and typing filters it. */
  rows: readonly Row[];
  /** What else can be done here. They stay in view below the rows. */
  actions?: readonly Row[];
  /** What typing looks through, where that is not the rows. */
  search?: readonly Row[];
  /** What to say when there are no rows. */
  empty?: string;
}
export interface ReportPage extends PageBase {
  kind: 'report';
  /** What the body is, where that is not what the first row does. */
  heading?: string;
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
export interface UsagePage extends PageBase {
  kind: 'usage';
  rows?: never;
  data: import('../surfaces/usage.js').UsageData;
}
export type Page = ListPage | ReportPage | FormPage | UsagePage;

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
  /** Shown as an example while the field is empty. What can be used as it is belongs in `initial`. */
  example?: string;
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
  meta?: string | Facts;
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
  /** The notice says that it did not happen. */
  failed?: boolean;
  /** What needs more attention than a notice, which is short and soon gone. It joins the conversation. */
  remark?: string;
} & (
  | { to: 'stay' | 'root' | 'close'; select?: string }
  /** One page back, unless there were more steps to get here. */
  | { to: 'back'; steps?: number; select?: string }
  | { to: 'page'; page: PageSource; replace?: boolean }
  /** Something to read, called after the row that led there unless it has a title. It joins the conversation when the page that asked is gone. */
  | { to: 'report'; markdown: string; title?: string; replace?: boolean }
  | { to: 'surface'; surface: OpenRequest }
);

export interface Confirmation extends Question, Pick<Verb<void>, 'abortable' | 'progress'> {
  run(signal: AbortSignal): Promise<Next>;
}

/** A page that needs no reading, or one that is built when it is opened. */
export const page = (subject: string, load: PageSource['load']): PageSource => ({ subject, load });

/** Another surface as a page of this one, so that Esc comes back here. */
export const nested = (source: PageSource): PageSource => ({ ...source, root: true });
