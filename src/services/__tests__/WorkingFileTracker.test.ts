import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkingFileTracker } from '../WorkingFileTracker.js';
import { PatchManager } from '../PatchManager.js';

const sessions = vi.hoisted(() => ({ directory: '' }));
vi.mock('../../config/paths.js', async original => ({
  ...await original<object>(), getProjectSessionsDir: () => sessions.directory,
}));

let root: string;
let tracker: WorkingFileTracker;
const at = (file: string) => path.join(root, file);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ally-working-files-'));
  sessions.directory = path.join(root, 'sessions');
  for (const file of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(at(file), file);
  tracker = new WorkingFileTracker(() => 'mine');
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function editIn(session: string, file: string, content: string) {
  const patches = new PatchManager({ getSessionId: () => session, sessionsDir: sessions.directory });
  await patches.initialize();
  const before = await fs.readFile(at(file), 'utf8');
  // Record times have millisecond precision.
  await new Promise(resolve => setTimeout(resolve, 5));
  await fs.writeFile(at(file), content);
  await patches.captureOperation('apply-patch', at(file), before, content);
}

it('announces each outside change once and names a known editor', async () => {
  await tracker.observe([at('a.txt'), at('b.txt'), at('c.txt')]);
  expect(await tracker.poll()).toBeUndefined();

  await editIn('theirs', 'a.txt', 'changed by another session');
  await editIn('mine', 'b.txt', 'changed by another agent');
  await fs.rm(at('c.txt'));
  const notice = await tracker.poll();
  expect(notice?.metadata).toMatchObject({ persistent: true, promptContextUpdate: true });
  expect(notice?.content).toMatch(/a\.txt \(edited by another Ally session\)/);
  expect(notice?.content).toMatch(/b\.txt \(edited by another agent in this session\)/);
  expect(notice?.content).toMatch(/c\.txt \(no longer exists\)/);
  expect(await tracker.poll()).toBeUndefined();
});

it('stays quiet about this agent’s own edits, untouched content and files it never saw', async () => {
  await tracker.observe([at('a.txt'), at('b.txt')]);
  await editIn('mine', 'a.txt', 'own edit');
  await tracker.observe([at('a.txt')]);
  await fs.writeFile(at('b.txt'), 'b.txt');
  await fs.writeFile(at('c.txt'), 'never read');
  expect(await tracker.poll()).toBeUndefined();
});

it('does not guess who made an unrecorded change', async () => {
  await tracker.observe([at('a.txt')]);
  await fs.writeFile(at('a.txt'), 'changed in an editor');
  const notice = await tracker.poll();
  expect(notice?.content).toMatch(/a\.txt\n/);
  expect(notice?.content).toContain('may have been the user or a shell command');
});

it('names the command that was running when a file changed, and only then', async () => {
  await tracker.observe([at('a.txt'), at('b.txt'), at('c.txt')]);
  await fs.writeFile(at('b.txt'), 'changed before the command');
  const result = await tracker.duringCommand('sed -i `x`\n  <a.txt>', async () => {
    await fs.writeFile(at('a.txt'), 'changed by the command');
    await fs.writeFile(at('b.txt'), 'changed again during it');
    return 'done';
  });
  expect(result).toBe('done');
  const notice = (await tracker.poll())?.content;
  expect(notice).toContain('a.txt (changed while your command `sed -i \'x\' a.txt` ran)');
  expect(notice).toMatch(/b\.txt\n/);
  expect(notice).toContain('most likely');

  await expect(tracker.duringCommand('false', async () => {
    await fs.writeFile(at('c.txt'), 'changed by a failing command');
    throw new Error('failed');
  })).rejects.toThrow('failed');
  await fs.writeFile(at('c.txt'), 'changed again afterwards');
  expect((await tracker.poll())?.content).not.toContain('your command `false`');
});

it('names an undo by the user, once', async () => {
  await tracker.observe([at('a.txt')]);
  tracker.noteUndone([at('a.txt')]);
  await fs.writeFile(at('a.txt'), 'as it was before the edit');
  const notice = await tracker.poll();
  expect(notice?.content).toMatch(/a\.txt \(the user undid an edit\)/);
  expect(notice?.content).not.toContain('Where no editor is named');
  await fs.writeFile(at('a.txt'), 'changed some other way');
  expect((await tracker.poll())?.content).not.toContain('undid');
});

it('attributes large files by size and modification time, only while the command version survives', async () => {
  const file = at('a.txt');
  const size = 5 * 1024 * 1024 + 1;
  await fs.truncate(file, size);
  await tracker.observe([file]);
  await tracker.duringCommand('inspect', () => fs.stat(file));
  expect(await tracker.poll()).toBeUndefined();

  await tracker.duringCommand('grow', () => fs.appendFile(file, 'x'));
  expect((await tracker.poll())?.content).toContain('command `grow`');
  expect(await tracker.poll()).toBeUndefined();

  await tracker.duringCommand('rewrite', () => fs.utimes(file, 1000, 1000));
  expect((await tracker.poll())?.content).toContain('command `rewrite`');

  await tracker.duringCommand('superseded', () => fs.utimes(file, 2000, 2000));
  await fs.utimes(file, 3000, 3000);
  expect((await tracker.poll())?.content).toContain('may have been the user');

  await fs.truncate(file, size + 2);
  await tracker.duringCommand('late', () => fs.truncate(file, size + 3));
  expect((await tracker.poll())?.content).toContain('may have been the user');
});
