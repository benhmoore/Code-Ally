import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PermissionChoice, TrustManager } from '../TrustManager.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType as E } from '../../types/index.js';

let root: string;
let stream: ActivityStream;
let trust: TrustManager;
let prompts: Array<{ requestId: string; options: PermissionChoice[] }>;
let dismissed: string[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ally-task-approval-')));
  await writeFile(path.join(root, 'a.txt'), 'a');
  await writeFile(path.join(root, 'b.txt'), 'b');
  stream = new ActivityStream();
  trust = new TrustManager('manual', stream);
  prompts = [];
  dismissed = [];
  stream.subscribe(E.PERMISSION_REQUEST, event => prompts.push(event.data as any));
  stream.subscribe(E.PERMISSION_DISMISSED, event => dismissed.push(event.data.requestId));
});
afterEach(async () => {
  trust.cleanup();
  await rm(root, { recursive: true, force: true });
});

const context = () => ({ requiresConfirmation: true, workspaceRoot: root });
const edit = (file: string) => trust.checkPermission('apply-patch', { file_path: file, patch: '@@' }, file, context());
const shell = (command: string) => trust.checkPermission('bash', { command }, { command }, context());
const answer = (index: number, choice: PermissionChoice) => stream.emit({
  id: 'answer', type: E.PERMISSION_RESPONSE, timestamp: Date.now(),
  data: { requestId: prompts[index]!.requestId, choice },
});
async function prompted(count: number) {
  for (let turn = 0; turn < 50 && prompts.length < count; turn++) await new Promise(resolve => setTimeout(resolve, 2));
  expect(prompts).toHaveLength(count);
}

it('covers later ordinary edits until the task ends', async () => {
  const first = edit(path.join(root, 'a.txt'));
  await prompted(1);
  expect(prompts[0]!.options).toContain(PermissionChoice.ALLOW_TASK);
  answer(0, PermissionChoice.ALLOW_TASK);
  expect(await first).toBe(true);
  expect(await edit(path.join(root, 'b.txt'))).toBe(true);
  expect(prompts).toHaveLength(1);

  trust.endTask();
  const next = edit(path.join(root, 'b.txt'));
  await prompted(2);
  answer(1, PermissionChoice.ALLOW);
  expect(await next).toBe(true);
});

it('also answers covered prompts already waiting, but not other tools or protected files', async () => {
  const waiting = [edit(path.join(root, 'a.txt')), edit(path.join(root, 'b.txt')), edit(path.join(root, '.env')), shell('npm test')];
  await prompted(4);
  answer(0, PermissionChoice.ALLOW_TASK);
  expect(await waiting[0]).toBe(true);
  expect(await waiting[1]).toBe(true);
  expect(dismissed).toEqual([prompts[1]!.requestId]);
  answer(2, PermissionChoice.ALLOW);
  answer(3, PermissionChoice.ALLOW);
  await Promise.all(waiting);
});

it('is not offered for sensitive commands or protected files, and never covers them', async () => {
  const first = shell('npm test');
  await prompted(1);
  answer(0, PermissionChoice.ALLOW_TASK);
  await first;
  expect(await shell('npm run lint')).toBe(true);

  const risky = shell('rm -rf /');
  await prompted(2);
  expect(prompts[1]!.options).not.toContain(PermissionChoice.ALLOW_TASK);
  answer(1, PermissionChoice.ALLOW);
  await risky;

  const secret = edit(path.join(root, '.env'));
  await prompted(3);
  expect(prompts[2]!.options).not.toContain(PermissionChoice.ALLOW_TASK);
  answer(2, PermissionChoice.ALLOW);
  await secret;
});

it('does not follow a link out of the workspace', async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), 'ally-task-outside-'));
  try {
    await writeFile(path.join(outside, 'secret.txt'), 'x');
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    const first = edit(path.join(root, 'a.txt'));
    await prompted(1);
    answer(0, PermissionChoice.ALLOW_TASK);
    await first;
    const linked = edit(path.join(root, 'link.txt'));
    await prompted(2);
    answer(1, PermissionChoice.ALLOW);
    await linked;
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
