/**
 * The pages of one surface: what is open, what is being read or done, and
 * where a finished action leads.
 */
import { formatError } from '@utils/errorUtils.js';
import type { Notify } from '../shell/notices.js';
import { confirm } from './confirmation.js';
import { isChanged, proceed, startForm, stepBack, typeInto, valuesOf, type FormDraft } from './formState.js';
import { page, type FormPage, type Next, type Page, type PageSource, type Row, type Verb, type OpenRequest } from './page.js';
import type { Question } from '@shared/surface.js';
import { rowsInView } from './rows.js';

/** Reading that finishes sooner is not worth a message. */
const SLOW_MS = 150;

export interface PageHost {
  close(): void;
  open(surface: OpenRequest): void;
  notify: Notify;
  /** Put something to read in the conversation. */
  report(markdown: string): void;
}

interface Level {
  id: number;
  /** The rows that led here. A draft is kept by it, so leaving a form and returning loses nothing. */
  path: string;
  source: PageSource;
  page?: Page;
  /** Why it could not be read. */
  failure?: string;
  loading?: AbortController;
  /** Long enough to say so. */
  slow?: boolean;
  selected?: string;
  filter: string;
  /** What was typed before the page was there. */
  typedAhead: string;
}

interface Work {
  progress: string;
  abortable: boolean;
  controller: AbortController;
}

export interface PageState {
  /** Changes when another page is shown. */
  id: number;
  /** There is nothing before what is shown, so Esc closes the surface. */
  first: boolean;
  subject: string;
  page?: Page;
  selected?: string;
  filter: string;
  draft?: FormDraft;
  /** Why the page could not be read. */
  failure?: string;
  /** Why the last action did not happen. */
  problem?: string;
  /** Keys that act on the page wait for this. Shown once `slow`. */
  waiting?: { progress?: string; abortable: boolean; canceling: boolean };
  slow: boolean;
}

/** When the selected row is gone, the one that took its place. */
function keptSelection(before: Page | undefined, after: Page | undefined, selected: string | undefined): string | undefined {
  const [old, now] = [before, after].map(page => {
    const { every, actions } = rowsInView(page, '');
    return [...every, ...actions];
  });
  const at = old!.findIndex(row => row.id === selected);
  if (at < 0 || now!.some(row => row.id === selected)) return selected;
  const remains = (row: Row) => now!.some(({ id }) => id === row.id);
  return (old!.slice(at).find(remains) ?? old!.slice(0, at).findLast(remains))?.id;
}

export class PageStack {
  private readonly levels: Level[] = [];
  private readonly drafts = new Map<string, { form: FormPage; draft: FormDraft }>();
  private readonly listeners = new Set<() => void>();
  private nextId = 0;
  private work?: Work;
  private workSlow = false;
  private problem?: string;
  private closed = false;
  private unwatch?: () => void;
  private state: PageState;

  constructor(sources: readonly PageSource[], private readonly host: PageHost) {
    for (const [index, source] of sources.entries()) {
      const level = this.add(source, String(index));
      if (index === sources.length - 1) this.load(level);
    }
    this.state = this.describe();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): PageState => this.state;

  /** Follow the data of the page in front. */
  mount(): () => void {
    this.closed = false;
    this.watch();
    return () => {
      this.closed = true;
      this.unwatch?.();
      this.unwatch = undefined;
      for (const level of this.levels) level.loading?.abort();
      // What was started finishes and is reported. Only what can stop is stopped.
      if (this.work?.abortable) this.work.controller.abort();
      this.work = undefined;
    };
  }

  select(id: string): void {
    this.top.selected = id;
    this.problem = undefined;
    this.changed();
  }

  filter(text: string): void {
    const { page: shown, filter, selected } = this.top;
    // The first match, until all rows are back: then the one that was found.
    this.top.selected = text ? undefined : rowsInView(shown, filter, selected).selected?.id;
    this.top.filter = text;
    this.problem = undefined;
    this.changed();
  }

  /** Keep what is typed while the page in front is still to come. */
  typeAhead(change: (text: string) => string): boolean {
    if (!this.arriving) return false;
    this.top.typedAhead = change(this.top.typedAhead);
    return true;
  }

  /** Change what is entered in the form in front. */
  write(change: (draft: FormDraft) => FormDraft): void {
    const { page: form, path } = this.top;
    if (form?.kind !== 'form') return;
    this.drafts.set(path, { form, draft: change(this.draftOf(this.top)!) });
    this.problem = undefined;
    this.changed();
  }

  retry(): void {
    this.load(this.top);
    this.changed();
  }

  /** What Enter and a click do. */
  activate(row: Row): void {
    if (this.busy || row.unavailable) return;
    this.select(row.id);
    if (row.open) this.push(row.open.page, row.id);
    else if (row.run) void this.perform(row.label, row.run, undefined);
  }

  /** What Enter does in a form. */
  submit(): void {
    const { page: form } = this.top;
    if (this.busy || form?.kind !== 'form') return;
    const { draft, ready } = proceed(form.fields, this.draftOf(this.top)!);
    this.write(() => draft);
    if (ready) void this.perform(form.title, form.submit, valuesOf(form.fields, draft));
  }

  /** One step: stop what can be stopped, clear the filter, then the step or page before, then close. */
  back(): void {
    if (this.work?.abortable) {
      this.work.controller.abort();
      return this.changed();
    }
    // It finishes on its own, and `perform` reports it.
    this.work = undefined;
    if (this.top.filter) return this.filter('');
    const step = this.stepBefore();
    if (step) return this.write(() => step);
    const question = this.levels.length === 1 ? this.leaving() : undefined;
    if (question) return this.push(confirm({ ...question, run: async () => ({ to: 'close' }) }), 'leave');
    this.pop();
  }

  /** What to ask before the surface closes and takes what was entered with it. */
  private leaving(): Question | undefined {
    const asked = this.top.source.leaving?.();
    if (asked) return asked;
    const unsaved = [...this.drafts.values()].find(({ form, draft }) => isChanged(form.fields, draft));
    return unsaved && {
      question: 'Discard what you entered?', effect: `"${unsaved.form.title}" is not saved.`, verb: 'Discard', danger: true,
    };
  }

  /** The form one step earlier, if it has one. */
  private stepBefore(): FormDraft | undefined {
    const { page: form } = this.top;
    return form?.kind === 'form' ? stepBack(form, this.draftOf(this.top)!) : undefined;
  }

  /** The page in front has not been read yet. */
  private get arriving(): boolean {
    return this.top.loading !== undefined && !this.top.page && !this.top.failure;
  }

  private draftOf({ path, page: form }: Level): FormDraft | undefined {
    return form?.kind === 'form' ? startForm(form.fields, this.drafts.get(path)?.draft) : undefined;
  }

  private get top(): Level {
    return this.levels.at(-1)!;
  }

  /** Where the surface in front starts. */
  private get home(): number {
    return Math.max(0, this.levels.findLastIndex(({ source }) => source.root));
  }

  private get busy(): boolean {
    return this.work !== undefined || (this.top.loading !== undefined && !this.top.page);
  }

  private add(source: PageSource, path: string): Level {
    const level: Level = { id: this.nextId++, path, source, filter: '', typedAhead: '' };
    this.levels.push(level);
    return level;
  }

  private push(source: PageSource, step: string): void {
    this.problem = undefined;
    this.load(this.add(source, `${this.top.path}/${step}`));
    this.watch();
    this.changed();
  }

  private pop(steps = 1, select?: string): void {
    if (this.levels.length <= steps) return this.close();
    for (const level of this.levels.splice(this.levels.length - steps)) level.loading?.abort();
    if (select !== undefined) this.top.selected = select;
    this.problem = undefined;
    // What the page after it did may have changed this one.
    this.load(this.top);
    this.watch();
    this.changed();
  }

  /** Go back after something was done. What was typed on the way there, or further on, is used up. */
  private finish(steps: number, select?: string): void {
    const [left] = steps ? this.levels.slice(-steps) : [];
    if (left) for (const path of this.drafts.keys()) {
      if (path === left.path || path.startsWith(`${left.path}/`)) this.drafts.delete(path);
    }
    this.pop(steps, select);
  }

  private close(): void {
    this.closed = true;
    this.host.close();
    this.changed();
  }

  private watch(): void {
    this.unwatch?.();
    const level = this.top;
    this.unwatch = level.source.subscribe?.(() => {
      this.load(level);
      this.changed();
    });
  }

  /** A page that is already shown stays until the new one is there. */
  private load(level: Level): void {
    level.loading?.abort();
    const controller = new AbortController();
    level.loading = controller;
    const settle = (result: Pick<Level, 'page' | 'failure'>) => {
      if (level.loading !== controller || controller.signal.aborted) return;
      const selected = keptSelection(level.page, result.page, level.selected);
      Object.assign(level, { page: undefined, failure: undefined, loading: undefined, slow: false, selected }, result);
      this.useTyped(level);
      this.changed();
    };
    const failed = (error: unknown) => settle({ failure: formatError(error) });
    try {
      const result = level.source.load(controller.signal);
      if (!(result instanceof Promise)) return settle({ page: result });
      void result.then(page => settle({ page }), failed);
      setTimeout(() => {
        if (level.loading !== controller || controller.signal.aborted) return;
        level.slow = true;
        this.changed();
      }, SLOW_MS);
    } catch (error) {
      failed(error);
    }
  }

  /** Give what was typed ahead to the filter or the first field, where a moment later it would have gone. */
  private useTyped(level: Level): void {
    const { page: shown, typedAhead: text } = level;
    if (!shown || !text.trim()) return;
    level.typedAhead = '';
    if (shown.kind === 'form') {
      const draft = this.draftOf(level)!;
      this.drafts.set(level.path, { form: shown, draft: typeInto(draft, shown.fields[draft.focus]!, text) });
    } else if (rowsInView(shown, '').filterable) level.filter = text.trimStart();
  }

  private fail(message: string): void {
    this.problem = message;
    this.changed();
  }

  private async perform<T>(label: string, verb: Verb<T>, value: T): Promise<void> {
    const work: Work = { progress: verb.progress ?? label, abortable: verb.abortable === true, controller: new AbortController() };
    this.work = work;
    this.workSlow = false;
    this.problem = undefined;
    this.changed();
    const slow = setTimeout(() => {
      if (this.work !== work) return;
      this.workSlow = true;
      this.changed();
    }, SLOW_MS);
    let next: Next;
    try {
      next = await verb.run(value, work.controller.signal);
    } catch (error) {
      if (this.work === work) {
        this.work = undefined;
        // Someone who cancelled knows that it did not happen.
        if (work.controller.signal.aborted) this.changed();
        else this.fail(formatError(error));
      } else if (!work.controller.signal.aborted) {
        this.host.notify(`${label}: ${formatError(error)}`, { failed: true });
      }
      return;
    } finally {
      clearTimeout(slow);
    }
    if (this.work === work) {
      this.work = undefined;
      return this.follow(next, verb.label, label);
    }
    // The page it started on is gone, so there is only the result to report.
    const result = next.to === 'report' ? next.markdown : next.remark;
    if (result) this.host.report(result);
    // What only leads on has done nothing yet, and is not followed any more.
    else if (next.notice || !['page', 'surface'].includes(next.to)) this.notify(next, `Finished: ${label}`);
    if (!this.closed) this.retry();
  }

  private notify({ notice, failed }: Next, otherwise?: string): void {
    const text = notice ?? otherwise;
    if (text) this.host.notify(text, ...(failed ? [{ failed }] : []));
  }

  /** `step` tells the way there from others, and `label` is what was chosen. */
  private follow(next: Next, step: string, label: string): void {
    this.notify(next);
    if (next.remark) this.host.report(next.remark);
    switch (next.to) {
      case 'stay':
        if (next.select) this.top.selected = next.select;
        return this.retry();
      case 'back': return this.finish(next.steps ?? 1, next.select);
      case 'root': return this.finish(this.levels.length - 1 - this.home, next.select);
      case 'close': return this.finish(this.levels.length - this.home);
      case 'surface':
        this.host.open(next.surface);
        return this.changed();
      case 'page':
        if (next.replace) {
          const { path } = this.levels.pop()!;
          this.drafts.delete(path);
          this.load(this.add(next.page, path));
          this.watch();
          return this.changed();
        }
        return this.push(next.page, step);
      case 'report': {
        const { markdown, title = label.replace(/…$/, ''), replace } = next;
        return this.follow({
          to: 'page', replace, page: page('result', () => ({ kind: 'report', title, body: { markdown } })),
        }, step, label);
      }
    }
  }

  /** The page before stays in view until the next one is there or is slow to come. */
  private describe(): PageState {
    const top = this.top;
    const before = this.levels.at(-2);
    const { arriving } = this;
    const shown = arriving && !top.slow && before?.page ? before : top;
    return {
      id: shown.id,
      first: this.levels.length === 1 && !this.stepBefore(),
      subject: shown.source.subject,
      page: shown.page,
      selected: shown.selected,
      filter: shown.filter,
      draft: this.draftOf(shown),
      failure: shown.failure,
      problem: this.problem,
      waiting: this.work
        ? { progress: this.work.progress, abortable: this.work.abortable, canceling: this.work.controller.signal.aborted }
        : arriving ? { abortable: true, canceling: false } : undefined,
      slow: this.work ? this.workSlow || this.work.controller.signal.aborted : top.slow === true && !top.page,
    };
  }

  private changed(): void {
    this.state = this.describe();
    this.listeners.forEach(listener => listener());
  }
}
