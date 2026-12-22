import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isPathWithinAllowedDirectories, setExtraAllowedRoots } from '../PathSecurity.js';
import { classifyAutoAction } from '../AutoActionPolicy.js';
import { clearUserReferencedPaths, grantUserReferencedPaths } from '../UserReferencedPaths.js';

describe('temporary file access', () => {
  let base: string;
  let temp: string;
  let shot: string;

  beforeEach(async () => {
    setExtraAllowedRoots([]);
    base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'temp-read-')));
    temp = path.join(base, 'T');
    await mkdir(path.join(temp, 'TemporaryItems'), { recursive: true });
    shot = path.join(temp, 'TemporaryItems', 'Screenshot.png');
    await writeFile(shot, 'png');
    vi.stubEnv('TMPDIR', temp);
  });

  afterEach(async () => {
    clearUserReferencedPaths();
    vi.unstubAllEnvs();
    setExtraAllowedRoots([os.tmpdir()]);
    await rm(base, { recursive: true, force: true });
  });

  it('admits reads but not writes', async () => {
    expect(await isPathWithinAllowedDirectories(shot, { access: 'read' })).toBe(true);
    expect(await isPathWithinAllowedDirectories(shot)).toBe(false);
  });

  it('does not follow a symlink out of the temporary directory', async () => {
    const link = path.join(temp, 'link');
    await symlink('/etc/hosts', link);
    expect(await isPathWithinAllowedDirectories(link, { access: 'read' })).toBe(false);
  });

  it('ignores a TMPDIR outside the system temporary locations', async () => {
    for (const [directory, file] of [['/etc', '/etc/hosts'], [os.homedir(), path.join(os.homedir(), '.zshrc')], ['/', '/etc/hosts']]) {
      vi.stubEnv('TMPDIR', directory);
      expect(await isPathWithinAllowedDirectories(file!, { access: 'read' })).toBe(false);
    }
  });

  it('keeps auto mode asking until the user names the file', async () => {
    const read = (file_path: string) => classifyAutoAction({ toolName: 'read', args: { file_path }, workspaceRoot: process.cwd() });
    expect((await read(shot)).kind).toBe('ask');
    grantUserReferencedPaths(shot);
    expect((await read(shot)).kind).toBe('allow');
  });
});
