import React from 'react';
import { describe, expect, it } from 'vitest';
import { fitHints, hint, hintText, KeyHints, listHints } from '../KeyHints.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';

describe('key hints', () => {
  it('writes keys and verbs from the keymap', () => {
    expect(hintText(hint('app', 'details'))).toBe('ctrl+o details');
    expect(hintText(hint('surface', ['up', 'down']))).toBe('↑↓ move');
    expect(hintText(hint('transcript', ['pageUp', 'pageDown']))).toBe('pgup/pgdn scroll');
    expect(hintText(hint('surface', 'back', 'close'))).toBe('esc close');
  });

  it('drops hints from the right and never the way out', () => {
    const hints = listHints('open', 'close');
    const shown = (width: number) => fitHints(hints, width).map(hintText).join(' · ');
    expect(shown(80)).toBe('↑↓ move · enter open · esc close');
    expect(shown(31)).toBe('↑↓ move · esc close');
    expect(shown(12)).toBe('esc close');
    expect(shown(1)).toBe('esc close');
  });

  it('puts Esc last wherever it was given', () => {
    const [close, ...rest] = listHints('open', 'close').reverse();
    expect(fitHints([close!, ...rest], 80).at(-1)).toEqual(close);
  });

  it('draws them on one row', () => {
    expect(renderToString(<KeyHints inline width={20} hints={listHints('open', 'close')}/>, { columns: 20 }))
      .toBe('↑↓ move · esc close');
  });
});
