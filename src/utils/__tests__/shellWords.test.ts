import { describe, expect, it } from 'vitest';
import { commandLine, shellWords } from '@utils/shellWords.js';

describe('shellWords', () => {
  it.each([
    ['node /tmp/server.js --flag "a b"', ['node', '/tmp/server.js', '--flag', 'a b']],
    ["  npx   -y '@scope/server' ", ['npx', '-y', '@scope/server']],
    ['--name="a b"c', ['--name=a bc']],
    ['a\\ b "say \\"hi\\"" \'\\n\'', ['a b', 'say "hi"', '\\n']],
    ['"C:\\Program Files\\x"', ['C:\\Program Files\\x']],
    ['run "" $HOME', ['run', '', '$HOME']],
    ['', []],
  ])('splits %s', (line, words) => expect(shellWords(line)).toEqual(words));

  it('says which quote is open', () => expect(() => shellWords('node "a b')).toThrow('A " is not closed'));
});

it('writes words so that they are read back as they were', () => {
  const words = ['node', '/tmp/x.js', '--flag', 'a b', "it's", '', '$HOME'];
  expect(commandLine(words)).toBe(`node /tmp/x.js --flag 'a b' 'it'\\''s' '' '$HOME'`);
  expect(shellWords(commandLine(words))).toEqual(words);
});
