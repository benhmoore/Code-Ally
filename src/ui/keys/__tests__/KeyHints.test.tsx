import React from 'react';
import { describe, expect, it } from 'vitest';
import type { Scope } from '../keymap.js';
import { AmbientHints, fitHints, footerHints, hint, hintText, KeyHints } from '../KeyHints.js';
import { Owner, renderToString } from '../../components/__tests__/helpers/keys.js';

const LIST = footerHints('surface', { move: true, enter: 'open', leave: 'close' });

describe('key hints', () => {
  it('writes keys and verbs from the keymap', () => {
    expect(hintText(hint('app', 'details'))).toBe('ctrl+o details');
    expect(hintText(hint('surface', ['up', 'down']))).toBe('↑↓ move');
    expect(hintText(hint('transcript', ['pageUp', 'pageDown']))).toBe('pgup/pgdn scroll');
    expect(hintText(hint('surface', 'back', 'close'))).toBe('esc close');
  });

  it('writes every footer in one order: moving, Enter, other keys, Esc', () => {
    const footer = footerHints('request', { leave: 'cancel', keys: [hint('request', 'toggle')], enter: 'next', move: true });
    expect(footer.map(hintText).join(' · ')).toBe('↑↓ move · enter next · space toggle · esc cancel');
    expect(footerHints('request', { leave: 'deny' }).map(hintText)).toEqual(['esc deny']);
  });

  it('drops hints from the right, what Enter does after the rest, and never the way out', () => {
    const shown = (width: number) => fitHints(LIST, width).map(hintText).join(' · ');
    expect(shown(80)).toBe('↑↓ move · enter open · esc close');
    expect(shown(31)).toBe('enter open · esc close');
    expect(shown(12)).toBe('esc close');
    expect(shown(1)).toBe('esc close');
  });

  it('puts Esc last wherever it was given', () => {
    const [close, ...rest] = [...LIST].reverse();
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
    const owners = new Set<Scope>(['transcript', 'composer', 'browsing', ...(scope ? [scope] : [])]);
    expect(renderToString(<>{[...owners].map(owner => <Owner key={owner} scope={owner}/>)}<AmbientHints hints={hints} width={80}/></>).trim()).toBe(shown);
  });

  it('leaves out of an ambient line a key that nothing would answer', () => {
    const hints = [hint('transcript', 'pageUp'), hint('composer', 'find')];
    expect(renderToString(<><Owner scope="composer"/><AmbientHints hints={hints} width={80}/></>).trim()).toBe('ctrl+f find');
  });

  it('draws them on one row', () => {
    expect(renderToString(<KeyHints width={20} hints={LIST}/>, { columns: 20 }))
      .toBe('esc close');
  });
});
