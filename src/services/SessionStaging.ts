/**
 * Puts only this session's recorded edits in the git index.
 *
 * `git add` stages whole files. When several sessions, or the user, work in one
 * folder, a file can hold changes from all of them. This replays the session's
 * own edits onto the version git already has, so the working files and everyone
 * else's changes stay as they are.
 */
import { spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { applyUnifiedDiff } from '../utils/patchApplier.js';
import { calculateDiffStats, createUnifiedDiff } from '../utils/diffUtils.js';
import { formatError } from '../utils/errorUtils.js';
import { decodeTextEditSource } from '../utils/textEditContent.js';

/** One file's edits, oldest first, as unified diffs. */
export interface RecordedFileEdits {
  file: string;
  diffs: string[];
}

export interface StagedFile {
  path: string;
  additions: number;
  deletions: number;
  /** The working file has changes that this session did not record. */
  otherChanges: boolean;
}

export interface StagingResult {
  staged: StagedFile[];
  /** Files whose recorded edits are all in the index or the last commit already. */
  upToDate: string[];
  /** Any problem means that nothing was staged. */
  problems: Array<{ path: string; reason: string }>;
  /** Staged before this call by someone else, or by an earlier `git add`. */
  alreadyStaged: string[];
}

interface PlannedFile {
  relative: string;
  mode: string;
  content: string;
  staged: StagedFile;
}

class StagingProblem extends Error {}

export async function stageRecordedEdits(edits: readonly RecordedFileEdits[], directory: string, signal?: AbortSignal): Promise<StagingResult> {
  const git = (args: string[], input?: string) => runGit(args, directory, input, signal);
  const root = await realpath((await git(['rev-parse', '--show-toplevel'])).toString().replace(/\n$/, ''));
  const inRoot = (args: string[], input?: string) => runGit(args, root, input, signal);
  const alreadyStaged = (await inRoot(['diff', '--cached', '--name-only', '-z'])).toString().split('\0').filter(Boolean);

  const planned: PlannedFile[] = [];
  const upToDate: string[] = [];
  const problems: StagingResult['problems'] = [];
  for (const { file, diffs } of edits) {
    let relative = file;
    try {
      const target = await realpath(file).catch(() => { throw new StagingProblem('It no longer exists.'); });
      relative = path.relative(root, target).split(path.sep).join('/');
      if (relative.startsWith('../') || path.isAbsolute(relative)) throw new StagingProblem('It is outside this repository.');
      const plan = await planFile(target, relative, diffs, inRoot);
      if (plan) planned.push(plan);
      else upToDate.push(relative);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof StagingProblem)) throw error;
      problems.push({ path: relative, reason: error.message });
    }
  }
  if (!problems.length && planned.length) {
    const entries: string[] = [];
    for (const { relative, mode, content } of planned) {
      const id = (await inRoot(['hash-object', '-w', '--stdin', '--path', relative], content)).toString().trim();
      entries.push(`${mode} ${id}\t${relative}\0`);
    }
    // One index update, so a failure cannot leave some of the files staged.
    await inRoot(['update-index', '--add', '-z', '--index-info'], entries.join(''));
  }
  return { staged: problems.length ? [] : planned.map(file => file.staged), upToDate, problems, alreadyStaged };
}

async function planFile(
  target: string, relative: string, diffs: readonly string[],
  git: (args: string[], input?: string) => Promise<Buffer>
): Promise<PlannedFile | undefined> {
  const listed = (await git(['ls-files', '-s', '-z', '--', `:(literal)${relative}`])).toString().split('\0').filter(Boolean);
  if (listed.length > 1) throw new StagingProblem('It has an unresolved merge conflict.');
  const [mode, id] = listed[0]?.split(/[ \t]/) ?? [];
  if (!id) {
    const ignored = await git(['check-ignore', '-q', '--', relative]).then(() => true, () => false);
    if (ignored) return undefined;
  }

  let base: string;
  let working: string;
  try {
    // Filters apply the same line endings the working file, and so the recorded edits, use.
    base = id ? decodeTextEditSource(await git(['cat-file', '--filters', `--path=${relative}`, id])) : '';
    working = decodeTextEditSource(await readFile(target));
  } catch (error) {
    throw new StagingProblem(`It cannot be read as text: ${formatError(error)}`);
  }

  const content = replayMissingEdits(base, diffs);
  if (content === undefined) {
    throw new StagingProblem('This session\'s edits do not fit the version in git. They probably overlap changes that are not recorded as this session\'s.');
  }
  if (content === base && id) return undefined;
  // Never stage text that has since been changed or removed in the working file.
  const change = createUnifiedDiff(base, content, relative);
  if (content !== working && !applyUnifiedDiff(change, working, true).success) {
    throw new StagingProblem('Something else has since changed the same lines in the working file.');
  }
  const { additions, deletions } = calculateDiffStats(change);
  return {
    relative, content,
    mode: mode ?? ((await stat(target)).mode & 0o111 ? '100755' : '100644'),
    staged: { path: relative, additions, deletions, otherChanges: content !== working },
  };
}

/**
 * Add the edits the base does not have yet. Earlier edits may already be
 * committed, so find the newest point where every edit before it can be taken
 * out of the base and every edit after it can be put in.
 */
export function replayMissingEdits(base: string, diffs: readonly string[]): string | undefined {
  for (let included = diffs.length; included >= 0; included--) {
    let content: string | undefined = base;
    for (let index = included - 1; index >= 0 && content !== undefined; index--) {
      content = applyUnifiedDiff(diffs[index]!, content, true).content;
    }
    if (content === undefined) continue;
    content = base;
    for (let index = included; index < diffs.length && content !== undefined; index++) {
      content = applyUnifiedDiff(diffs[index]!, content).content;
    }
    if (content !== undefined) return content;
  }
  return undefined;
}

function runGit(args: string[], cwd: string, input?: string, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, signal, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let problem = '';
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => { problem = (problem + chunk).slice(0, 2000); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(Buffer.concat(output));
      else reject(new Error(problem.trim() || `git ${args[0]} exited with code ${code}`));
    });
    // git may exit before reading all of its input; its exit code reports that.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
