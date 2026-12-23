import React from 'react';
import { expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { KEY, mountSurface } from '../../components/__tests__/helpers/keys.js';
import { contextOf } from '../../surfaces/__tests__/context.js';
import { confirm } from '../../pages/confirmation.js';
import type { OpenRequest } from '../../pages/page.js';
import { SurfaceView } from '../SurfaceView.js';

function show(request: OpenRequest, services: Record<string, unknown> = {}, geometry = { columns: 100, rows: 34 }) {
  const host = { close: vi.fn(), open: vi.fn(), notify: vi.fn(), report: vi.fn() };
  const press = mountSurface(<SurfaceView request={request} context={contextOf(services)} {...host}/>, geometry);
  return { ...host, press, see: (text: string) => vi.waitFor(() => expect(press.frame()).toContain(text)) };
}

it('draws a surface that is made of pages', async () => {
  const run = vi.fn(async () => ({ to: 'close' as const, notice: 'Cleared' }));
  const { press, close, notify } = show({ kind: 'page', page: confirm({ question: 'Clear this conversation?', effect: 'Its history is deleted.', verb: 'Clear', danger: true, run }) });
  await press(KEY.down, KEY.enter);
  expect(run).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith('Cleared');
  expect(close).toHaveBeenCalledOnce();
});

it('sets up with long model names in a small terminal', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: Array.from({ length: 30 }, (_, index) => ({
    id: `model-${index}-${'long-model-name'.repeat(5)}`, capabilities: ['tools'],
  })) })));
  try {
    const config = { ...DEFAULT_CONFIG, provider: 'rapid-mlx', endpoint: 'http://fixture:8888', setup_completed: false };
    const { press, see } = show({ kind: 'setup' }, { config_manager: { getConfig: () => config } }, { columns: 40, rows: 12 });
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
