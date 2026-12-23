import { describe, expect, it } from 'vitest';
import { resolveColorSupport } from '../colorSupport.js';

describe('color support', () => {
  it.each([
    ['a color terminal', { TERM: 'xterm-256color' }, 3, true, { color: true, level: 3 }],
    ['NO_COLOR', { NO_COLOR: '1' }, 3, true, { color: false, level: 1 }],
    ['an empty NO_COLOR', { NO_COLOR: '' }, 3, true, { color: true, level: 3 }],
    ['NO_COLOR into a pipe', { NO_COLOR: '1' }, 0, false, { color: false, level: 0 }],
    ['FORCE_COLOR into a pipe', { FORCE_COLOR: '1' }, 0, false, { color: true, level: 1 }],
    ['FORCE_COLOR over NO_COLOR', { FORCE_COLOR: '3', NO_COLOR: '1' }, 3, true, { color: true, level: 3 }],
    ['FORCE_COLOR=0', { FORCE_COLOR: '0' }, 0, true, { color: false, level: 1 }],
    ['a dumb terminal', { TERM: 'dumb' }, 0, true, { color: false, level: 0 }],
    ['a pipe', {}, 0, false, { color: false, level: 0 }],
  ] as const)('%s', (_name, env, detected, isTTY, expected) => {
    expect(resolveColorSupport(env, detected, isTTY)).toEqual(expected);
  });
});
