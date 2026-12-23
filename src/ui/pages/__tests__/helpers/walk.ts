/** Go through the pages of a surface as data: what they say and where their rows lead, not how they look. */
import { afterEach, vi } from 'vitest';
import { joined } from '@utils/format.js';
import type { Page, PageSource, OpenRequest } from '../../page.js';
import { enter, moveTo, toggle } from '../../formState.js';
import { PageStack } from '../../pageStack.js';
import { rowsInView } from '../../rows.js';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach(close => close()));

export function walk(...sources: readonly PageSource[]) {
  const notices: string[] = [];
  const opened: OpenRequest[] = [];
  const reports: string[] = [];
  const close = vi.fn();
  const stack = new PageStack(sources, {
    close,
    open: surface => opened.push(surface),
    notify: text => { notices.push(text); },
    report: markdown => { reports.push(markdown); },
  });
  open.push(stack.mount());

  const settled = () => vi.waitFor(() => {
    const state = stack.getState();
    if (state.waiting) throw new Error(`Still waiting for ${state.waiting.progress ?? state.subject}`);
    return state;
  });
  const page = async (): Promise<Page> => {
    const { page: shown, failure } = await settled();
    if (!shown) throw new Error(failure);
    return shown;
  };
  /** What someone sees of them: items and actions, and the facts of each as one text. */
  const rows = async () => {
    const { every, actions } = rowsInView(await page(), '');
    return [...every, ...actions].map(item => ({ ...item, meta: typeof item.meta === 'object' ? joined(...item.meta) : item.meta }));
  };
  const row = async (id: string) => {
    const all = await rows();
    const found = all.find(item => item.id === id);
    if (!found) throw new Error(`No row "${id}" among ${all.map(item => item.id).join(', ')}`);
    return found;
  };
  return {
    notices, opened, reports, close, page, rows, row,
    ids: async () => (await rows()).map(item => item.id),
    title: async () => (await page()).title,
    /** Why the page could not be read, or why the last action did not happen. */
    problem: async () => {
      const { failure, problem } = await settled();
      return failure ?? problem;
    },
    /** Press Enter on one row after another. */
    choose: async (...ids: string[]) => {
      for (const id of ids) stack.activate(await row(id));
      await settled();
    },
    /** Replace the text of the field in use and press Enter. */
    type: async (text: string) => {
      const { page: form } = await settled();
      if (form?.kind !== 'form') throw new Error('No form to type in');
      stack.write(draft => enter(draft, form.fields[draft.focus]!, { text, cursor: text.length }));
      stack.submit();
      await settled();
    },
    /** Go to options of the field in use, and press Enter on the last one. */
    pick: async (...ids: string[]) => {
      const { page: form } = await settled();
      for (const id of ids) stack.write(draft => {
        const field = form?.kind === 'form' ? form.fields[draft.focus] : undefined;
        if (field?.kind !== 'choice') throw new Error('No choice to make');
        const there = moveTo(draft, field, field.options.findIndex(option => option.id === id));
        return field.many ? toggle(there, field) : there;
      });
      stack.submit();
      await settled();
    },
    /** What is entered in the form so far. */
    draft: async () => (await settled()).draft,
    /** Without waiting, to stop something that is going on. */
    back: () => stack.back(),
    start: async (id: string) => stack.activate(await row(id)),
  };
}
