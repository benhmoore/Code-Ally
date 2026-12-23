import React from 'react';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, renderToString } from './helpers/keys.js';
import { ProgressIndicator } from '../ProgressIndicator.js';
import { SPINNERS } from '../../theme/glyphs.js';

describe('ProgressIndicator', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['arc', 'blink'] as const)('moves the %s through its frames in one column', async type => {
    let tick = () => {};
    let frame = 0;
    const ticker = AnimationTicker.getInstance();
    vi.spyOn(ticker, 'getFrame').mockImplementation(() => frame);
    vi.spyOn(ticker, 'subscribe').mockImplementation(callback => { tick = callback; return () => {}; });
    const press = mount(<ProgressIndicator type={type}/>);
    await press();
    for (const [index, glyph] of SPINNERS[type].entries()) {
      frame = SPINNERS[type].length + index;
      tick();
      // A blank frame of the blink is not recorded by the fake terminal.
      if (glyph.trim()) await vi.waitFor(() => expect(press.frame().trimEnd()).toBe(glyph));
    }
  });

  it('shows work in progress unless told otherwise', () => {
    expect(SPINNERS.arc).toContain(renderToString(<ProgressIndicator/>));
  });
});
