import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WriteScope } from '../WriteScope.js';

let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ally-write-scope-')));
  await mkdir(at('src', 'ui'), { recursive: true });
  await mkdir(at('other'));
  await writeFile(at('src', 'main.ts'), '');
});
afterEach(() => rm(root, { recursive: true, force: true }));

it('covers listed files, folders and what is created below them', async () => {
  const scope = await WriteScope.create(['src/ui/', 'src/main.ts', 'docs'], root);
  expect(await scope.firstOutside([at('src/ui/deep/new.ts'), at('src/main.ts'), at('docs/new.md')])).toBeUndefined();
  expect(await scope.firstOutside([at('src/main.ts'), at('src/main.ts.bak')])).toBe(at('src/main.ts.bak'));
  expect(await scope.firstOutside([at('src/ui/../../other/x.ts')])).toBe(at('src/ui/../../other/x.ts'));
  expect(scope.describe()).toBe('src/ui, src/main.ts, docs');
});

it('follows links to where an edit would land', async () => {
  await symlink(at('other'), at('src', 'ui', 'link'));
  const scope = await WriteScope.create(['src/ui'], root);
  expect(await scope.firstOutside([at('src/ui/link/x.ts')])).toBe(at('src/ui/link/x.ts'));
});

it('rejects paths it cannot enforce', async () => {
  await expect(WriteScope.create(['src/**'], root)).rejects.toThrow('without wildcards');
  await expect(WriteScope.create([' '], root)).rejects.toThrow('Cannot limit edits');
});
