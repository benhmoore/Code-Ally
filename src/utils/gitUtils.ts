import { execFileSync } from 'node:child_process';

/** The branch checked out in the working directory, also before its first commit. Null outside a repository. */
export function getGitBranch(): string | null {
  try {
    const branch = execFileSync('git', ['branch', '--show-current'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    return branch.trim() || 'detached HEAD';
  } catch {
    return null;
  }
}
