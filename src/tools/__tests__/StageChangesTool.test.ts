import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ActivityStream } from '../../services/ActivityStream.js';
import { PatchManager } from '../../services/PatchManager.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { StageChangesTool } from '../StageChangesTool.js';

let root: string;
let sessions: string;
let patches: PatchManager;
const registry = ServiceRegistry.getInstance();
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
], { cwd: root, encoding: 'utf8' });
const at = (file: string) => path.join(root, file);
const staged = (file: string) => git('show', `:${file}`);
const read = (file: string) => fs.readFile(at(file), 'utf8');
const stage = (paths?: string[]) => new StageChangesTool(new ActivityStream()).execute(paths ? { paths } : {}, 'call');

/** An edit made through Ally's tools: written and recorded. */
async function edit(file: string, from: string | null, to: string) {
  const before = from === null ? '' : await read(file);
  const after = from === null ? to : before.replace(from, to);
  await fs.writeFile(at(file), after);
  await patches.captureOperation(from === null ? 'write' : 'apply-patch', at(file), before, after);
}
/** A change by anyone else. */
const outside = async (file: string, from: string, to: string) => fs.writeFile(at(file), (await read(file)).replace(from, to));

const LINES = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ally-stage-')));
  sessions = await fs.mkdtemp(path.join(os.tmpdir(), 'ally-stage-sessions-'));
  git('init', '-q', '-b', 'main');
  await fs.writeFile(at('shared.txt'), LINES);
  await fs.writeFile(at('other.txt'), 'theirs\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  registry['_services'].clear();
  patches = new PatchManager({ getSessionId: () => 'me', sessionsDir: sessions });
  await patches.initialize();
  registry.registerInstance('patch_manager', patches);
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  registry['_services'].clear();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(sessions, { recursive: true, force: true });
});

it('stages this session’s edits and leaves everyone else’s in the working files', async () => {
  await outside('shared.txt', 'line 2\n', 'line 2\ninserted by them\n');
  await edit('shared.txt', 'line 20\n', 'line 20 mine\n');
  await outside('shared.txt', 'line 35\n', 'line 35 theirs\n');
  await outside('other.txt', 'theirs', 'theirs again');
  await edit('new file.txt', null, 'created\n');
  const before = await read('shared.txt');

  const result = await stage();
  expect(result.success, result.error).toBe(true);
  expect(staged('shared.txt')).toBe(LINES.replace('line 20\n', 'line 20 mine\n'));
  expect(staged('new file.txt')).toBe('created\n');
  expect(git('diff', '--cached', '--name-only').trim().split('\n')).toEqual(['new file.txt', 'shared.txt']);
  expect(await read('shared.txt')).toBe(before);
  expect(result.content).toContain('- shared.txt +1 -1');
  expect(result.content).toContain('did not record, left unstaged: shared.txt');
});

it('stages only what is new since earlier commits of the same file', async () => {
  await edit('shared.txt', 'line 20\n', 'line 20 first\n');
  await edit('shared.txt', 'line 20 first\n', 'line 20 second\n');
  await stage();
  git('commit', '-qm', 'mine');
  expect((await stage()).content).toContain('Nothing new to stage.');

  await edit('shared.txt', 'line 20 second\n', 'line 20 third\n');
  await edit('shared.txt', 'line 30\n', 'line 30 mine\n');
  expect((await stage()).content).toContain('- shared.txt +2 -2');
  expect(staged('shared.txt')).toContain('line 20 third\n');
  expect(staged('shared.txt')).toContain('line 30 mine\n');
});

it('stages nothing when edits overlap changes it did not record', async () => {
  await outside('shared.txt', 'line 20\n', 'line 20 theirs\n');
  await edit('shared.txt', 'line 20 theirs\n', 'line 20 theirs and mine\n');
  await edit('other.txt', 'theirs', 'mine');
  const result = await stage();
  expect(result.success).toBe(false);
  expect(result.error).toContain('- shared.txt: ');
  expect(git('diff', '--cached', '--name-only')).toBe('');

  // The unaffected file can still be staged by itself.
  expect((await stage([at('other.txt')])).success).toBe(true);
  expect(staged('other.txt')).toBe('mine\n');
});

it('does not stage an edit that someone has since undone or replaced', async () => {
  await edit('shared.txt', 'line 20\n', 'line 20 mine\n');
  await outside('shared.txt', 'line 20 mine\n', 'line 20\n');
  const result = await stage();
  expect(result.success).toBe(false);
  expect(result.error).toContain('changed the same lines');
});

it('keeps the file mode and the stored line endings', async () => {
  await fs.writeFile(at('.gitattributes'), 'crlf.txt text eol=crlf\n');
  await fs.writeFile(at('crlf.txt'), 'one\r\ntwo\r\n');
  await fs.chmod(at('crlf.txt'), 0o755);
  git('add', '.');
  git('commit', '-qm', 'crlf');
  await edit('crlf.txt', 'two', 'TWO');
  expect((await stage()).success).toBe(true);
  expect(git('ls-files', '-s', 'crlf.txt')).toMatch(/^100755 /);
  expect(staged('crlf.txt')).toBe('one\nTWO\n');
  expect(git('diff', '--name-only')).toBe('');
});

it('mentions files staged beforehand and reports when there is nothing to do', async () => {
  expect((await stage()).error).toContain('no recorded edits');
  await outside('other.txt', 'theirs', 'staged by them');
  git('add', 'other.txt');
  await edit('shared.txt', 'line 1\n', 'line 1 mine\n');
  expect((await stage()).content).toMatch(/Staged before this call.*other\.txt/);
});

it('handles an edit inside a new empty file and ignored files', async () => {
  await fs.writeFile(at('.gitignore'), 'ignored.txt\n');
  await edit('empty.txt', null, '');
  await edit('ignored.txt', null, 'x\n');
  const result = await stage();
  expect(result.success, result.error).toBe(true);
  expect(staged('empty.txt')).toBe('');
  expect(git('diff', '--cached', '--name-only').trim()).toBe('empty.txt');
});
