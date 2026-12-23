import { describe, expect, it } from 'vitest';
import type { Completion } from '@services/completion.js';
import { completionEffect } from '../completionUtils.js';

const completion = (overrides: Partial<Completion> = {}): Completion =>
  ({ value: 'item', type: 'option', replaceStart: 0, replaceEnd: 0, ...overrides });

describe('what a key does with a suggestion', () => {
  it('runs a complete slash command with Enter', () => {
    expect(completionEffect(completion({ type: 'command', complete: true }), 'enter', false, '/he')).toBe('run');
  });

  it('keeps a command that needs an argument in the editor', () => {
    expect(completionEffect(completion({ type: 'command', complete: false }), 'enter', true, '/he')).toBe('insert');
  });

  it('never submits from Tab', () => {
    expect(completionEffect(completion({ type: 'command', complete: true }), 'tab', true, '/he')).toBe('insert');
    expect(completionEffect(completion({ type: 'directory', settled: true }), 'tab', false, '/he')).toBe('insert');
  });

  it('sends what is typed when that is valid already, unless a suggestion was gone to', () => {
    const settled = completion({ type: 'directory', settled: true });
    expect(completionEffect(settled, 'enter', false, '/he')).toBe('send');
    expect(completionEffect(settled, 'enter', true, '/he')).toBe('insert');
  });

  it('sends what is typed when that is the suggestion', () => {
    const value = completion({ value: 'dark', replaceStart: 7 });
    expect(completionEffect(value, 'enter', false, '/theme da')).toBe('insert');
    expect(completionEffect(value, 'enter', false, '/theme dark ')).toBe('insert');
    expect(completionEffect({ ...value, replaceEnd: 11 }, 'enter', false, '/theme dark')).toBe('send');
    expect(completionEffect({ ...value, replaceEnd: 11 }, 'enter', true, '/theme dark ')).toBe('send');
  });
});
