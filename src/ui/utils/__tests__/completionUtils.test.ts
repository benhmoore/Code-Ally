import { describe, expect, it } from 'vitest';
import type { Completion } from '@services/completion.js';
import { applyCompletion, completionEffect } from '../completionUtils.js';

const completion = (overrides: Partial<Completion> = {}): Completion =>
  ({ value: 'item', type: 'option', replaceStart: 0, replaceEnd: 0, ...overrides });

describe('what a key does with a suggestion', () => {
  it('runs a complete slash command with Enter', () => {
    expect(completionEffect(completion({ type: 'command', complete: true }), 'enter', false)).toBe('run');
  });

  it('keeps a command that needs an argument in the editor', () => {
    expect(completionEffect(completion({ type: 'command', complete: false }), 'enter', true)).toBe('insert');
  });

  it('never submits from Tab', () => {
    expect(completionEffect(completion({ type: 'command', complete: true }), 'tab', true)).toBe('insert');
    expect(completionEffect(completion({ type: 'directory', settled: true }), 'tab', false)).toBe('insert');
  });

  it('sends what is typed when that is valid already, unless a suggestion was gone to', () => {
    const settled = completion({ type: 'directory', settled: true });
    expect(completionEffect(settled, 'enter', false)).toBe('send');
    expect(completionEffect(settled, 'enter', true)).toBe('insert');
  });
});

describe('putting a suggestion in the text', () => {
  const todo = completion({ type: 'command', value: 'todo', insertText: '/todo', replaceEnd: 3 });

  it('is ready for the next word when asked', () => {
    expect(applyCompletion('/to', todo, true)).toEqual({ text: '/todo ', cursor: 6 });
    expect(applyCompletion('/to', todo, false)).toEqual({ text: '/todo', cursor: 5 });
  });

  it('does not add a second space', () => {
    expect(applyCompletion('/to now', todo, true)).toEqual({ text: '/todo now', cursor: 5 });
  });

  it('does not separate what goes on', () => {
    const directory = completion({ type: 'directory', value: 'src/', replaceStart: 6, replaceEnd: 8, continueInput: true });
    expect(applyCompletion('/open sr', directory, true)).toEqual({ text: '/open src/', cursor: 10 });
  });

  it('replaces only its own range', () => {
    const input = 'review @Comp please';
    const file = completion({ type: 'file', insertText: '@src/CompletionProvider.ts', replaceStart: 7, replaceEnd: 12 });
    expect(applyCompletion(input, file, true)).toEqual({ text: 'review @src/CompletionProvider.ts please', cursor: 33 });
    const git = completion({ value: 'git', replaceStart: 1, replaceEnd: 3 });
    expect(applyCompletion('!gi', git, true)).toEqual({ text: '!git ', cursor: 5 });
  });
});
