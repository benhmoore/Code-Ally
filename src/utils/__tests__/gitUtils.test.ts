import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getGitBranch } from '../gitUtils.js';

let folder: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: folder, stdio: 'ignore' });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'ally-branch-'));
  // A child process starts in the folder of its parent, and a test worker cannot change its own.
  vi.stubEnv('GIT_DIR', join(folder, '.git'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

it('knows the branch before and after the first commit, and when none is checked out', () => {
  expect(getGitBranch()).toBeNull();
  git('init', '--initial-branch=trunk');
  expect(getGitBranch()).toBe('trunk');
  git('commit', '--allow-empty', '--message=First');
  expect(getGitBranch()).toBe('trunk');
  git('checkout', '--detach');
  expect(getGitBranch()).toBe('detached HEAD');
});
