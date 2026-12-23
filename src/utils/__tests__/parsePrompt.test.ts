import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parsePrompt } from '@utils/parsePrompt.js';

describe('mode', () => {
  it.each([
    ['!git status', 'shell', 'git status', 1],
    ['  ! ls', 'shell', 'ls', 4],
    ['# use tabs', 'memory', 'use tabs', 2],
    ['/focus src', 'command', 'focus src', 1],
    ['/', 'command', '', 1],
    ['hello', 'chat', 'hello', 0],
    [' hello\n', 'chat', 'hello', 1],
    // Not at the beginning, so part of the message.
    ['fix #12 now!', 'chat', 'fix #12 now!', 0],
    ['/etc/hosts is empty', 'chat', '/etc/hosts is empty', 0],
    ['!', 'shell', '', 1],
    ['', 'chat', '', 0],
  ] as const)('%j is %s', (text, mode, body, prefix) => {
    expect(parsePrompt(text)).toMatchObject({ text, mode, body, prefix });
  });

  it('leaves the mark out of what can be completed', () => {
    for (const text of ['!gi', '#no', '/fo']) expect(text.slice(parsePrompt(text).prefix)).toBe(text.slice(1));
  });
});

describe('mentions', () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'mentions-'));
    mkdirSync(join(directory, 'src'));
    for (const name of ['a.ts', 'b c.ts', 'shot.png', 'odd).ts']) writeFileSync(join(directory, name), '');
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const mentioned = (text: string) => {
    const full = text.replaceAll('~', directory);
    return parsePrompt(full).mentions.map(({ path, kind, start, end }) =>
      ({ path: path.replace(directory, '~'), kind, text: full.slice(start, end).replace(directory, '~') }));
  };

  it('finds what exists, with its kind and its place', () => {
    expect(mentioned('compare @~/a.ts with @~/src and @~/shot.png')).toEqual([
      { path: '~/a.ts', kind: 'file', text: '@~/a.ts' },
      { path: '~/src', kind: 'directory', text: '@~/src' },
      { path: '~/shot.png', kind: 'image', text: '@~/shot.png' },
    ]);
  });

  it('takes a quoted path with spaces', () => {
    expect(mentioned('read @"~/b c.ts" now')).toEqual([{ path: '~/b c.ts', kind: 'file', text: '@"~/b c.ts"' }]);
  });

  it('leaves the punctuation of the sentence out, unless the file is called that', () => {
    expect(mentioned('(see @~/a.ts), or @~/odd).ts.').map(({ path }) => path)).toEqual(['~/a.ts', '~/odd).ts']);
  });

  it('ignores what does not exist, addresses, and paths without the mark', () => {
    expect(mentioned('ask me@~/a.ts about @~/none.ts and ~/a.ts')).toEqual([]);
  });

  it('are not looked for in a command to run', () => {
    expect(mentioned('!cat @~/a.ts')).toEqual([]);
    expect(mentioned('/open @~/a.ts')).toEqual([]);
  });
});
