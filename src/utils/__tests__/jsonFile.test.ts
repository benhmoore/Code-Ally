import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFile, mapOf, objectWith, UnreadableFileError } from '../jsonFile.js';
import { SchemaTooNewError } from '../versionedStore.js';

interface Store { items: { name: string }[] }
let dir: string;
let file: JsonFile<Store>;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'ally-json-'));
  file = new JsonFile(join(dir, 'store.json'), objectWith<Store>({ items: 'list' }));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('JsonFile', () => {
  it('reads nothing before anything was saved, and then what was', async () => {
    expect(await file.read()).toBeUndefined();
    await file.write({ items: [{ name: 'a' }] });
    expect(await file.read()).toEqual({ items: [{ name: 'a' }] });
  });

  it.each(['', '{', 'null', '[]', '{}', '{"items": 1}', '{"items": {"a": {}}}', '{"items": [null]}', '{"items": ["a"]}'])('neither reads nor replaces %j', async damaged => {
    await fs.writeFile(file.path, damaged);
    await expect(file.read()).rejects.toBeInstanceOf(UnreadableFileError);
    await expect(file.write({ items: [] })).rejects.toBeInstanceOf(UnreadableFileError);
    expect(await fs.readFile(file.path, 'utf8')).toBe(damaged);
  });

  it('keeps a damaged file under another name where a new one may take its place', async () => {
    await fs.writeFile(file.path, '{');
    expect(await file.readOrSetAside()).toBeUndefined();
    await file.write({ items: [] });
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

describe('what a file has to hold', () => {
  it('says which entry is not an object, before anything relies on it', () => {
    expect(() => objectWith({ servers: 'map' })({ servers: { good: {}, bad: null } })).toThrow('entry bad of "servers" is not an object');
    expect(() => objectWith({ servers: 'map' })({ servers: [] })).toThrow('"servers" is not a map');
    expect(() => objectWith({ tasks: ['id', 'title'] })({ tasks: [{ id: 'a', title: 'A' }, { id: 'b' }] })).toThrow('entry 1 of "tasks" has no "title"');
    expect(() => objectWith({ tasks: ['id'] })({ tasks: {} })).toThrow('"tasks" is not a list');
    expect(() => mapOf({ bad: 'text' })).toThrow('entry bad of the file is not an object');
  });

  it('hands on what is in order', () => {
    const contents = { servers: { good: {} }, more: 1 };
    expect(objectWith({ servers: 'map' })(contents)).toBe(contents);
    expect(mapOf({ good: {} })).toEqual({ good: {} });
  });
});
