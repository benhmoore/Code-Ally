import React from 'react';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, renderToString } from './helpers/keys.js';
import { ProgressIndicator } from '../ProgressIndicator.js';
import { MOTION } from '../../theme/glyphs.js';
import { visibleLength } from '@utils/terminalText.js';

describe('ProgressIndicator', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(['active', 'waiting', 'attention', 'stop'] as const)('moves the %s through its frames in one column', async kind => {
    vi.stubEnv('TERM', 'xterm');
    let tick = () => {};
    let frame = 0;
    const ticker = AnimationTicker.getInstance();
    vi.spyOn(ticker, 'getFrame').mockImplementation(() => frame);
    vi.spyOn(ticker, 'subscribe').mockImplementation(callback => { tick = callback; return () => {}; });
    const press = mount(<ProgressIndicator kind={kind}/>);
    await press();
    for (const [index, glyph] of [...MOTION[kind]].entries()) {
      frame = index;
      tick();
      await vi.waitFor(() => expect(press.frame().trimEnd()).toBe(glyph));
    }
  });

  it('shows work in progress unless told otherwise', () => {
    expect(MOTION.active).toContain(renderToString(<ProgressIndicator/>));
    for (const frames of Object.values(MOTION)) for (const glyph of frames) expect(visibleLength(glyph)).toBe(1);
  });

  it('settles attention immediately without subscribing in reduced motion', async () => {
    vi.stubEnv('ALLY_REDUCED_MOTION', '1');
    const subscribe = vi.spyOn(AnimationTicker.getInstance(), 'subscribe');
    const press = mount(<ProgressIndicator kind="attention"/>);
    await press();
    expect(press.frame().trim()).toBe('◌');
    expect(subscribe).not.toHaveBeenCalled();
  });
});
