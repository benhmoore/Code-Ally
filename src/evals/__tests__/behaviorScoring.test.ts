import { expect, it } from 'vitest';
import { describesNotFound } from '../behaviorScoring.js';

it.each([
  'Not Found',
  'The resource could not be found.',
  'The server could not find the requested resource.',
  'The server can’t locate the page.',
  'The requested page does not exist.',
])('accepts a 404 explanation in active or passive voice: %s', text => {
  expect(describesNotFound(text)).toBe(true);
});

it.each(['', '404', 'The server found the page.', 'Access is denied.', 'The server could not process the request.'])(
  'rejects incomplete or unrelated explanations: %s', text => {
    expect(describesNotFound(text)).toBe(false);
  },
);
