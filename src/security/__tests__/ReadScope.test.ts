import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import type { BaseTool } from '@tools/BaseTool.js';
import { GlobTool } from '@tools/GlobTool.js';
import { GrepTool } from '@tools/GrepTool.js';
import { ReadTool } from '@tools/ReadTool.js';
import { ReadScope } from '../ReadScope.js';

let root: string;
let scope: ReadScope;
const at = (...parts: string[]) => path.join(root, ...parts);
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ally-read-scope-')));
  await mkdir(at('sessions', 'now', 'segments'), { recursive: true });
  for (const file of ['sessions/old.json', 'sessions/now.json', 'sessions/now/segments/1.json', 'config.json']) await writeFile(at(file), '{"key":"needle"}\n');
  scope = await ReadScope.create(at('sessions'), [at('sessions', 'now.json'), at('sessions', 'now')]);
});
afterEach(() => rm(root, { recursive: true, force: true }));

it('covers one folder without the files and folders left out of it', async () => {
  expect(await scope.covers(at('sessions'))).toBe(true);
  expect(await scope.covers(at('sessions', 'old.json'))).toBe(true);
  for (const file of ['config.json', 'sessions/../config.json', 'sessions/now.json', 'sessions/now/segments/1.json', 'sessions-other']) {
    expect(await scope.covers(at(file)), file).toBe(false);
  }
});

it('follows links to what would be read', async () => {
  await symlink(at('config.json'), at('sessions', 'link.json'));
  await symlink(at('sessions'), at('alias'));
  expect(await scope.covers(at('sessions', 'link.json'))).toBe(false);
  expect(await scope.covers(at('alias', 'old.json'))).toBe(true);
});

describe('a tool of an agent that has one', () => {
  const run = (tool: new (stream: ActivityStream) => BaseTool, args: object, readScope: ReadScope | null = scope) =>
    new tool(new ActivityStream()).execute(args, 'call', undefined, false, false, { readScope: readScope ?? undefined });

  it('finds only what is covered', async () => {
    const found = await run(GlobTool, { patterns: ['**/*.json'], path: at('sessions') });
    expect(found.files).toEqual([expect.stringMatching(/old\.json$/)]);
    const matches = await run(GrepTool, { pattern: 'needle', path: at('sessions'), output_mode: 'files_with_matches' });
    expect(matches.success).toBe(true);
    expect(matches.total_files).toBe(1);
  });

  it('is refused anything else, which stays open to an agent without one', async () => {
    for (const [tool, args] of [
      [GlobTool, { patterns: ['*.json'], path: root }],
      [GrepTool, { pattern: 'needle', path: root }],
      [ReadTool, { file_path: at('config.json') }],
      [ReadTool, { file_path: at('sessions', 'now.json') }],
    ] as const) {
      const refused = await run(tool, args);
      expect(refused.success, JSON.stringify(args)).toBe(false);
      expect(refused.error).toContain('Access denied');
    }
    expect((await run(GlobTool, { patterns: ['*.json'], path: root }, null)).success).toBe(true);
  });
});
