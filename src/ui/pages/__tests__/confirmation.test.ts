import { expect, it, vi } from 'vitest';
import { page } from '../page.js';
import { confirm, confirmationPage } from '../confirmation.js';
import { selectedRow } from '../SelectList.js';
import { walk } from './helpers/walk.js';

const confirmation = () => ({
  question: 'Delete prompt "Release notes"?',
  effect: 'It cannot be recovered.',
  verb: 'Delete',
  run: vi.fn(async () => ({ to: 'root' as const, notice: 'Deleted' })),
});

it('puts Cancel first, selects it, and repeats the verb on the row that acts', () => {
  const asked = confirmationPage(confirmation());
  expect(asked).toMatchObject({ kind: 'list', title: 'Delete prompt "Release notes"?', text: 'It cannot be recovered.' });
  const rows = asked.kind === 'form' ? [] : asked.rows ?? [];
  expect(rows.map(({ label, danger, run }) => [label, danger ?? false, run?.label])).toEqual([
    ['Cancel', false, 'cancel'],
    ['Delete', true, 'delete'],
  ]);
  expect(selectedRow(rows, asked.kind === 'list' ? asked.selected : undefined)?.id).toBe('cancel');
});

it('keeps the choices in view under something longer to read', () => {
  const details = { text: 'one\ntwo' };
  expect(confirmationPage({ ...confirmation(), details })).toMatchObject({ kind: 'report', body: details, rows: [{ id: 'cancel' }, { id: 'confirm' }] });
});

it('does nothing and says nothing on Cancel, and acts once on the verb', async () => {
  const asked = confirmation();
  const at = walk(page('prompts', () => ({
    kind: 'list', title: 'Prompts', rows: [{ id: 'delete', label: 'Delete…', open: { verb: 'review', page: confirm(asked) } }],
  })));
  await at.choose('delete', 'cancel');
  expect(await at.title()).toBe('Prompts');
  expect(asked.run).not.toHaveBeenCalled();
  expect(at.notices).toEqual([]);
  await at.choose('delete', 'confirm');
  expect(asked.run).toHaveBeenCalledOnce();
  expect(at.notices).toEqual(['Deleted']);
  expect(await at.title()).toBe('Prompts');
});
