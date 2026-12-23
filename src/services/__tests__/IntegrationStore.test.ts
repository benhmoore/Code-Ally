import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../config/paths.js', async original => ({
  ...await original<typeof import('../../config/paths.js')>(),
  get ALLY_HOME() { return home.dir; },
}));
const { IntegrationStore } = await import('../IntegrationStore.js');

const path = () => join(home.dir, 'integrations.json');
beforeEach(async () => { home.dir = await fs.mkdtemp(join(tmpdir(), 'ally-integrations-')); });
afterEach(() => fs.rm(home.dir, { recursive: true, force: true }));

it('saves again what it does not know, and the key encrypted', async () => {
  await fs.writeFile(path(), JSON.stringify({ searchProvider: 'brave', later: { nested: [1] } }));
  const store = new IntegrationStore();
  await store.initialize();
  store.setSearchAPIKey('secret');
  await store.cleanup();

  const text = await fs.readFile(path(), 'utf8');
  expect(text).not.toContain('secret');
  expect(JSON.parse(text)).toMatchObject({ searchProvider: 'brave', searchCount: 0, later: { nested: [1] } });
  const reread = new IntegrationStore();
  await reread.initialize();
  expect(reread.getSettings()).toMatchObject({ searchProvider: 'brave', searchAPIKey: 'secret' });
});

it.each([
  ['a provider that there is none of', { searchProvider: 'altavista' }, /"searchProvider"/],
  ['a key that is no text', { searchAPIKey: 7 }, /"searchAPIKey"/],
  ['a count that is none', { searchCount: 'many' }, /"searchCount"/],
  ['a list', [], /does not hold an object/],
])('neither guesses nor replaces %s', async (_what, contents, reason) => {
  const saved = JSON.stringify(contents);
  await fs.writeFile(path(), saved);
  const store = new IntegrationStore();
  await expect(store.initialize()).rejects.toThrow(reason);
  await store.cleanup();
  await expect(store.saveSettings()).rejects.toThrow('cannot be read');
  expect(await fs.readFile(path(), 'utf8')).toBe(saved);
});
