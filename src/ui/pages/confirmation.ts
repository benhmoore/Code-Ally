/** Every question before a destructive action looks the same: Cancel is first and selected. */
import { page, type Confirmation, type Page, type PageSource, type Row } from './page.js';

export function confirmationPage({ question, effect, verb, details, abortable, progress, run }: Confirmation): Page {
  const rows: Row[] = [
    { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
    { id: 'confirm', label: verb, danger: true, run: { label: verb.toLowerCase(), abortable, progress, run: (_, signal) => run(signal) } },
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
