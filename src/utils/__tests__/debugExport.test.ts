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
  ['JSON', { headers: { authorization: 'hunter2hunter2' }, api_key: 'hunter2hunter2' }],
  ['JSON inside JSON', { body: JSON.stringify({ api_key: 'hunter2hunter2' }) }],
])('leaves out a key in %s', (_, content) => {
  const saved = readFileSync(writeDebugExport('activity', content), 'utf8');
  expect(saved).not.toContain('hunter2hunter2');
  if (typeof content === 'object') expect(() => JSON.parse(saved)).not.toThrow();
});
