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
