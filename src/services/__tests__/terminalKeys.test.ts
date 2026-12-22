import { expect, it } from 'vitest';
import { encodeKey } from '../terminalKeys.js';

it.each([
  ['Enter', '\r'], ['escape', '\x1b'], ['a', 'a'], ['+', '+'], [' ', ' '], ['é', 'é'],
  ['Ctrl+C', '\x03'], ['ctrl+c', '\x03'], ['Ctrl+Space', '\0'], ['Alt+b', '\x1bb'], ['Ctrl+Alt+a', '\x1b\x01'],
  ['Shift+Tab', '\x1b[Z'], ['Shift+a', 'A'], ['Alt++', '\x1b+'],
  ['Up', '\x1b[A'], ['Ctrl+Right', '\x1b[1;5C'], ['PageDown', '\x1b[6~'], ['Shift+Delete', '\x1b[3;2~'],
  ['F1', '\x1bOP'], ['F12', '\x1b[24~'],
])('encodes %s', (name, sequence) => {
  expect(encodeKey(name)).toBe(sequence);
});

it('uses application cursor sequences when the program asked for them', () => {
  expect(encodeKey('Up', true)).toBe('\x1bOA');
  expect(encodeKey('Shift+Up', true)).toBe('\x1b[1;2A');
});

it.each(['Entr', 'Hyper+a', 'Ctrl+1', 'Ctrl+Enterr'])('rejects %s', name => {
  expect(() => encodeKey(name)).toThrow(`Unknown key "${name}"`);
});
