/**
 * Every question before something is changed or taken away. Cancel is first and
 * selected, so that Enter pressed too early does nothing. A page that asks and
 * is not built here keeps to that, unless the row it starts on takes nothing
 * away: then that row may be the first.
 */
import { page, type Confirmation, type Page, type PageSource, type Row } from './page.js';

export function confirmationPage({ question, effect, verb, danger, details, abortable, progress, run }: Confirmation): Page {
  const rows: Row[] = [
    { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
    { id: 'confirm', label: verb, danger, run: { label: verb.toLowerCase(), abortable, progress, run: (_, signal) => run(signal) } },
  ];
  return details
    ? { kind: 'report', title: question, text: effect, body: details, rows }
    : { kind: 'list', title: question, text: effect, rows };
}

export const confirm = (confirmation: Confirmation): PageSource =>
  page('confirmation', () => confirmationPage(confirmation));

/** Someone agreed to what they read. Do nothing when it is no longer that. */
export function unchanged(expected: unknown, actual: unknown): void {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error('This changed in the meantime. Go back and look again.');
  }
}
