import React from 'react';
import { expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { KEY, mountSurface } from '../../components/__tests__/helpers/keys.js';
import { contextOf } from '../../surfaces/__tests__/context.js';
import { confirm } from '../../pages/confirmation.js';
import type { OpenRequest } from '../../pages/page.js';
import { SurfaceView } from '../SurfaceView.js';

const saved = { id: 'notes', title: 'Release notes', content: 'Write the notes', createdAt: 1, tags: ['docs'] };
function show(request: OpenRequest, library: object = {}, geometry = { columns: 100, rows: 34 }, services: object = {}) {
  const host = { close: vi.fn(), open: vi.fn(), notify: vi.fn(), report: vi.fn() };
  const press = mountSurface(<SurfaceView request={request} context={contextOf({ prompt_library_manager: library, ...services })} {...host}/>, geometry);
  return { ...host, press, see: (text: string) => vi.waitFor(() => expect(press.frame()).toContain(text)) };
}

it('draws a surface that is made of pages', async () => {
  const run = vi.fn(async () => ({ to: 'close' as const, notice: 'Cleared' }));
  const { press, close, notify } = show({ kind: 'page', page: confirm({ question: 'Clear this conversation?', effect: 'Its history is deleted.', verb: 'Clear', run }) });
  await press(KEY.down, KEY.enter);
  expect(run).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith('Cleared');
  expect(close).toHaveBeenCalledOnce();
});

it('edits a saved prompt and keeps the form open when it cannot be saved', async () => {
  const updatePrompt = vi.fn().mockRejectedValueOnce(new Error('Disk full')).mockResolvedValue(saved);
  const { press, see, close, notify } = show({ kind: 'promptEditor', id: 'notes' }, { getPrompt: async () => saved, updatePrompt });
  await see('Edit prompt');
  await press(' v2', KEY.enter, KEY.enter, KEY.enter);
  await see('The prompt was not saved: Disk full');
  expect(close).not.toHaveBeenCalled();
  expect(press.frame()).toContain('Release notes v2');
  await press(KEY.enter);
  expect(updatePrompt).toHaveBeenLastCalledWith('notes', { title: 'Release notes v2', content: 'Write the notes', tags: ['docs'] });
  expect(notify).toHaveBeenCalledWith('Updated Release notes v2');
  expect(close).toHaveBeenCalledOnce();
});

it('starts a new prompt from a message and says why one cannot be edited', async () => {
  const addPrompt = vi.fn(async () => saved);
  const fresh = show({ kind: 'promptEditor', content: 'From a message' }, { addPrompt });
  await fresh.see('From a message');
  await fresh.press('Mine', KEY.enter, KEY.enter, KEY.enter);
  expect(addPrompt).toHaveBeenCalledWith('Mine', 'From a message', []);
  const gone = show({ kind: 'promptEditor', id: 'nosuch' }, { getPrompt: async () => undefined });
  await gone.see('no longer exists');
});

it.each([{ columns: 40, rows: 12 }, { columns: 80, rows: 24 }])(
  'keeps the heading, the cursor in long content and the way out in view at $columns×$rows', async geometry => {
    const content = Array.from({ length: 16 }, (_, index) => `INSPECT-${index}`).join('\n');
    const { press, see } = show({ kind: 'promptEditor', id: 'notes' }, { getPrompt: async () => ({ ...saved, content }) }, geometry);
    await see('Edit prompt');
    await press(KEY.tab);
    expect(press.frame()).toContain('Edit prompt');
    expect(press.frame()).toContain('Content');
    expect(press.frame()).toContain('INSPECT-15');
    expect(press.frame()).toContain('esc');
    expect(press.frame().split('\n').length).toBeLessThanOrEqual(geometry.rows);
    // The arrows move in the text, not between the fields.
    await press(KEY.up, KEY.up);
    await press('here');
    expect(press.frame()).toContain('INSPECT-13here');
  }
);

it('sets up with long model names in a small terminal', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: Array.from({ length: 30 }, (_, index) => ({
    id: `model-${index}-${'long-model-name'.repeat(5)}`, capabilities: ['tools'],
  })) })));
  try {
    const config = { ...DEFAULT_CONFIG, provider: 'rapid-mlx', endpoint: 'http://fixture:8888', setup_completed: false };
    const { press, see } = show({ kind: 'setup' }, {}, { columns: 40, rows: 12 }, { config_manager: { getConfig: () => config } });
    for (const [step, keys] of [
      ['1 of 6 · Provider', [KEY.enter]], ['2 of 6 · Server', [KEY.enter, KEY.enter]], ['3 of 6 · Model', [KEY.enter]],
      ['4 of 6 · Context size', [KEY.enter]], ['5 of 6 · Permission mode', [KEY.enter]], ['6 of 6 · Review', []],
    ] as const) {
      await see(step);
      expect(press.frame()).toContain('enter');
      expect(press.frame()).toContain('esc');
      expect(press.frame()).not.toContain('long-model-name'.repeat(5));
      expect(press.frame().split('\n').length).toBeLessThanOrEqual(12);
      await press(...keys);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
