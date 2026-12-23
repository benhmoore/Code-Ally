import { expect, it } from 'vitest';
import { profileColor } from '../profileColors.js';

it('reads a profile color that is no longer offered as its nearest replacement', () => {
  expect(profileColor('cyan')).toBe('#6ca8ff');
  expect(profileColor('#50fa7b')).toBe('#f1fa8c');
  expect(profileColor('magenta')).toBe('magenta');
  expect(profileColor('red')).toBe('yellow');
  expect(profileColor(undefined)).toBe('yellow');
});
