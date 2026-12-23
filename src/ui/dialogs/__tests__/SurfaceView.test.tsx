import React from 'react';
import { expect, it, vi } from 'vitest';
import { KEY, mountSurface } from '../../components/__tests__/helpers/keys.js';
import { contextOf } from '../../surfaces/__tests__/context.js';
import type { SurfaceRequest } from '../../pages/page.js';
import { SurfaceView } from '../SurfaceView.js';

const saved = { id: 'notes', title: 'Release notes', content: 'Write the notes', createdAt: 1, tags: ['docs'] };
function show(request: SurfaceRequest, library: object = {}) {
  const host = { close: vi.fn(), open: vi.fn(), notify: vi.fn(), report: vi.fn() };
  const press = mountSurface(<SurfaceView request={request} context={contextOf({ prompt_library_manager: library })} {...host}/>);
  return { ...host, press, see: (text: string) => vi.waitFor(() => expect(press.frame()).toContain(text)) };
}

it('draws a surface that is made of pages', async () => {
  const run = vi.fn(async () => ({ to: 'close' as const, notice: 'Cleared' }));
  const { press, close, notify } = show({ kind: 'confirm', confirmation: { question: 'Clear this conversation?', effect: 'Its history is deleted.', verb: 'Clear', run } });
  await press(KEY.down, KEY.enter);
  expect(run).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith('Cleared');
  expect(close).toHaveBeenCalledOnce();
});

it('edits a saved prompt and keeps the form open when it cannot be saved', async () => {
  const updatePrompt = vi.fn().mockRejectedValueOnce(new Error('Disk full')).mockResolvedValue(true);
  const { press, see, close, notify } = show({ kind: 'promptEditor', id: 'notes' }, { getPrompt: async () => saved, updatePrompt });
  await see('Edit prompt');
  await press(' v2', KEY.enter);
  expect(notify).toHaveBeenLastCalledWith('The prompt was not saved: Disk full', { failed: true });
  expect(close).not.toHaveBeenCalled();
  expect(press.frame()).toContain('Release notes v2');
  await press(KEY.enter);
  expect(updatePrompt).toHaveBeenLastCalledWith('notes', { title: 'Release notes v2', content: 'Write the notes', tags: ['docs'] });
  expect(close).toHaveBeenCalledOnce();
});

it('starts a new prompt from a message and says why one cannot be edited', async () => {
  const addPrompt = vi.fn(async () => saved);
  const fresh = show({ kind: 'promptEditor', content: 'From a message' }, { addPrompt });
  await fresh.press('Mine', KEY.enter);
  expect(addPrompt).toHaveBeenCalledWith('Mine', 'From a message', []);
  const gone = show({ kind: 'promptEditor', id: 'nosuch' }, { getPrompt: async () => undefined });
  await vi.waitFor(() => expect(gone.notify).toHaveBeenCalledWith('Cannot edit the prompt: it no longer exists', { failed: true }));
  expect(gone.close).toHaveBeenCalledOnce();
});
