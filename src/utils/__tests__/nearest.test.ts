import { expect, it } from 'vitest';
import { nearest } from '../nearest.js';

it('finds a slip of the finger, and nothing that is only similar', () => {
  const names = ['model', 'memory', 'exit', 'mcp'];
  expect(nearest('moddel', names)).toBe('model');
  expect(nearest('mdoel', names)).toBe('model');
  expect(nearest('EXTI', names)).toBe('exit');
  expect(nearest('mpc', names)).toBe('mcp');
  expect(nearest('todo', names)).toBeUndefined();
  expect(nearest('tmp', names)).toBeUndefined();
});
