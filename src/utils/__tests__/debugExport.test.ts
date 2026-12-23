import { readFileSync, rmSync, statSync } from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { writeDebugExport } from '../debugExport.js';

const { folder } = vi.hoisted(() => ({ folder: `/tmp/ally-exports-${process.pid}` }));
vi.mock('../../config/paths.js', () => ({ EXPORTS_DIR: folder }));
afterAll(() => { rmSync(folder, { recursive: true, force: true }); });

it('saves text and JSON for this user only', () => {
  const text = writeDebugExport('activity', 'line\n\n');
  expect(text).toMatch(/\/activity-[\dTZ-]+\.txt$/);
  expect(readFileSync(text, 'utf8')).toBe('line\n');
  expect(statSync(text).mode & 0o777).toBe(0o600);
  expect(statSync(folder).mode & 0o777).toBe(0o700);

  const json = writeDebugExport('request', { model: 'fixture' });
  expect(json).toMatch(/\.json$/);
  expect(JSON.parse(readFileSync(json, 'utf8'))).toEqual({ model: 'fixture' });
});

it.each<[string, string | object]>([
  ['a setting', '/config set api_key=hunter2hunter2'],
  ['a header', 'Authorization: Bearer hunter2hunter2'],
  ['a header of another kind', 'Authorization: Basic hunter2hunter2'],
  ['an environment variable', 'export OPENAI_API_KEY=hunter2hunter2\nGITHUB_TOKEN="hunter2hunter2"\nDB_PASSWORD=hunter2hunter2'],
  ['a value with spaces', 'password: "correct hunter2hunter2 staple"'],
  ['an address', 'https://me:hunter2hunter2@example.com/v1'],
  ['a key by itself', 'Bad key ghp_hunter2hunter2'],
  ['JSON with other values', { token: 'a "quoted" hunter2hunter2', password: 12345, next: { api_key: null, tokens: 3 } }],
  ['JSON', { headers: { authorization: 'hunter2hunter2' }, api_key: 'hunter2hunter2' }],
  ['JSON inside JSON', { body: JSON.stringify({ api_key: 'hunter2hunter2' }) }],
])('leaves out a key in %s', (_, content) => {
  const saved = readFileSync(writeDebugExport('activity', content), 'utf8');
  expect(saved).not.toContain('hunter2hunter2');
  if (typeof content === 'object') expect(() => JSON.parse(saved)).not.toThrow();
});

it('leaves everything else as it is', () => {
  const content = { max_tokens: 5, estimatedTokens: 12, required: ['api_key'], api_key: null, parameters: { token: { type: 'string' } } };
  expect(JSON.parse(readFileSync(writeDebugExport('request', content), 'utf8'))).toEqual(content);
});
