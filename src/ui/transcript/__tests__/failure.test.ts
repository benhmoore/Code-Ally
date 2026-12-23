import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolCallState } from '@shared/index.js';
import { failureText, summarizeFailure } from '../failure.js';

const call = (error: string, more: Partial<ToolCallState> = {}): ToolCallState =>
  ({ id: 'a', toolName: 'bash', arguments: {}, status: 'error', startTime: 1, error, ...more });
const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join(' ');

describe('summarizeFailure', () => {
  it('shows a whole message that fits, however wide the terminal', () => {
    const text = 'The file changed on disk after it was read, so the edit was not applied to it';
    expect(summarizeFailure(call(text), 100)).toEqual({ text, shortened: false });
    expect(summarizeFailure(call(text), 40)).toEqual({ text, shortened: false });
  });

  it('shows the first line and says that there is more', () => {
    expect(summarizeFailure(call('Tests failed\n  at line 3'), 80)).toEqual({ text: 'Tests failed', shortened: true });
  });

  it('shortens a long path in the middle rather than losing the cause behind it', () => {
    const path = `/private/${'a-long-directory-name/'.repeat(6)}missing.txt`;
    const failure = summarizeFailure(call(`Failed to read ${path}: File not found`), 40)!;
    expect(failure.shortened).toBe(true);
    expect(failure.text).toMatch(/^Failed to read \/private\/a-long.*….*\/missing\.txt: File not found$/);
    expect(summarizeFailure(call(`Failed to read ${path}: File not found`), 200)).toMatchObject({ shortened: false });
  });

  it('stops after three rows', () => {
    const failure = summarizeFailure(call(words(40)), 20)!;
    expect(failure.shortened).toBe(true);
    expect(failure.text).toMatch(/^word0 word1 .*…$/);
    expect(failure.text.length).toBeLessThanOrEqual(60);
  });

  it('shows the end of what a linked plugin wrote', () => {
    const error = Array.from({ length: 12 }, (_, index) => `line ${index}`).join('\n');
    const failure = summarizeFailure(call(error, { isLinkedPlugin: true }), 80)!;
    expect(failure.text.split('\n')).toHaveLength(10);
    expect(failure).toMatchObject({ shortened: true, text: expect.stringMatching(/line 11$/) });
  });

  it('has nothing to say about a call that did not fail', () => {
    expect(summarizeFailure(call('old', { status: 'success' }), 80)).toBeUndefined();
    expect(summarizeFailure(call('old', { status: 'executing' }), 80)).toBeUndefined();
    expect(summarizeFailure(call(''), 80)).toBeUndefined();
  });
});

describe('failureText', () => {
  it('writes paths as the rest of the interface does', () => {
    expect(failureText(call(`Cannot read ${join(process.cwd(), 'src/app.ts')}`))).toBe('Cannot read src/app.ts');
    expect(failureText(call(`Cannot read ${join(homedir(), 'notes.txt')}`))).toBe('Cannot read ~/notes.txt');
  });

  it('does not repeat a denial to the user who made it', () => {
    const denied = { status: 'denied', error_type: 'permission_denied' } as const;
    expect(failureText(call('The user denied permission for bash. Ask the user what to do instead.', denied))).toBe('');
    expect(failureText(call('Access outside the project is not allowed', denied))).toBe('Access outside the project is not allowed');
  });

  it('leaves out a reason that only repeats the state', () => {
    const interrupted = { status: 'cancelled', error_type: 'interrupted' } as const;
    for (const text of ['Permission request interrupted', 'Command interrupted by user', 'Tool execution interrupted by user'])
      expect(failureText(call(text, interrupted))).toBe('');
    expect(failureText(call('Form canceled by user', { status: 'cancelled', error_type: 'form_cancelled' }))).toBe('');
    const told = 'Tool execution interrupted before the edit was committed.';
    expect(failureText(call(told, interrupted))).toBe(told);
  });

  it('does not run terminal codes from a command', () => {
    expect(failureText(call('\x1b[31mred\x1b[0m'))).toBe('red');
  });
});
