import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFile, objectWith, UnreadableFileError } from '../jsonFile.js';
import { SchemaTooNewError } from '../versionedStore.js';

interface Store { items: string[] }
let dir: string;
let file: JsonFile<Store>;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'ally-json-'));
  file = new JsonFile(join(dir, 'store.json'), objectWith<Store>('items'));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('JsonFile', () => {
  it('reads nothing before anything was saved, and then what was', async () => {
    expect(await file.read()).toBeUndefined();
    await file.write({ items: ['a'] });
    expect(await file.read()).toEqual({ items: ['a'] });
  });

  it.each(['', '{', 'null', '[]', '{"items": 1}'])('neither reads nor replaces %j', async damaged => {
    await fs.writeFile(file.path, damaged);
    await expect(file.read()).rejects.toBeInstanceOf(UnreadableFileError);
    await expect(file.write({ items: [] })).rejects.toBeInstanceOf(UnreadableFileError);
    expect(await fs.readFile(file.path, 'utf8')).toBe(damaged);
  });

  it('keeps a damaged file under another name where a new one may take its place', async () => {
    await fs.writeFile(file.path, '{');
    expect(await file.readOrSetAside()).toBeUndefined();
    await file.write({ items: ['new'] });
    const [store, kept] = (await fs.readdir(dir)).sort();
    expect([store, await fs.readFile(join(dir, kept!), 'utf8')]).toEqual(['store.json', '{']);
  });

  it('does not set aside what a newer version wrote', async () => {
    const newer = new JsonFile<Store>(file.path, () => { throw new SchemaTooNewError('store', 9, 1); });
    await fs.writeFile(file.path, '{}');
    await expect(newer.readOrSetAside()).rejects.toBeInstanceOf(SchemaTooNewError);
    expect(await fs.readdir(dir)).toEqual(['store.json']);
  });
});
