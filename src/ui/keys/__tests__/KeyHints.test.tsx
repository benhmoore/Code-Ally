import React from 'react';
import { describe, expect, it } from 'vitest';
import type { Scope } from '../keymap.js';
import { AmbientHints, fitHints, hint, hintText, KeyHints, listHints } from '../KeyHints.js';
import { Owner, renderToString } from '../../components/__tests__/helpers/keys.js';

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

  it.each<[Scope | undefined, string]>([
    [undefined, 'pgup/pgdn scroll · ctrl+f find · esc latest'],
    ['composer', 'pgup/pgdn scroll · ctrl+f find · esc latest'],
    ['completion', 'ctrl+f find'],
    ['fleet', 'pgup/pgdn scroll · ctrl+f find'],
    ['surface', ''],
    ['request', ''],
  ])('leaves out of an ambient line what goes elsewhere while %s has the keys', (scope, shown) => {
    const hints = [hint('transcript', ['pageUp', 'pageDown']), hint('composer', 'find'), hint('browsing', 'latest')];
    expect(renderToString(<>{scope && <Owner scope={scope}/>}<AmbientHints hints={hints} width={80}/></>).trim()).toBe(shown);
  });

  it('draws them on one row', () => {
    expect(renderToString(<KeyHints inline width={20} hints={listHints('open', 'close')}/>, { columns: 20 }))
      .toBe('↑↓ move · esc close');
  });
});
