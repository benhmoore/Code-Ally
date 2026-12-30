import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool } from '../ApplyPatchTool.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';
import { ReadStateManager } from '../../services/ReadStateManager.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import {
  compactCompletedToolCall,
  toolCallHasCompactablePayload,
} from '../../agent/compaction/ToolCallArgumentCompaction.js';

let directory: string;
let stream: ActivityStream;
let tool: ApplyPatchTool;
let reads: ReadStateManager;
const registry = ServiceRegistry.getInstance();

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ally-patch-files-'));
  registry['_services'].clear();
  reads = new ReadStateManager();
  registry.registerInstance('read_state_manager', reads);
  stream = new ActivityStream();
  tool = new ApplyPatchTool(stream);
});

afterEach(async () => {
  vi.restoreAllMocks();
  registry['_services'].clear();
  await fs.rm(directory, { recursive: true, force: true });
});

async function fixture(name: string, content: string, read = true) {
  const file = path.join(directory, name);
  await fs.writeFile(file, content);
  if (read) reads.trackRead(file, 1, content.split('\n').length);
  return file;
}

const change = (file_path: string, from: string, to: string) => ({ file_path, patch: `@@\n-${from}\n+${to}` });
const text = (file: string) => fs.readFile(file, 'utf8');

it('applies related edits together and reports each file', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\n');
  const result = await tool.execute({ files: [change(a, 'one', 'ONE'), change(b, 'two', 'TWO')] });
  expect(result.success).toBe(true);
  expect(result.content).toContain('Updated 2 files');
  expect(result.content).toContain(a);
  expect(result.content).toContain(b);
  expect(result.diff).toContain('+ONE');
  expect(result.diff).toContain('+TWO');
  expect(await text(a)).toBe('ONE\n');
  expect(await text(b)).toBe('TWO\n');
});

it('joins entries that name the same file, in any order', async () => {
  const a = await fixture('a.txt', 'one\ntwo\nthree\n');
  const result = await tool.execute({ files: [
    change(a, 'three', 'THREE'),
    { file_path: path.relative(process.cwd(), a), patch: '--- a.txt\n+++ a.txt\n@@\n-one\n+ONE\n' },
  ] });
  expect(result.success).toBe(true);
  expect(await text(a)).toBe('ONE\ntwo\nTHREE\n');
});

it.each([
  ['empty', ''],
  ['blank', '  \n'],
  ['context only', '@@\n two'],
  ['missing hunk header', '+stray addition'],
  ['headers only', '--- a.txt\n+++ a.txt'],
  ['creation', '--- /dev/null\n+++ a.txt\n@@\n-two\n+TWO'],
  ['binary header', '--- a\0.txt\n+++ a.txt\n@@\n-two\n+TWO'],
  ['oversized header', '--- ' + 'x'.repeat(999_970) + '\n+++ a.txt\n@@\n-two\n+TWO'],
])('rejects a repeated entry with %s before writing any target', async (_, patch) => {
  const a = await fixture('a.txt', 'one\ntwo\n');
  const b = await fixture('b.txt', 'three\n');
  const valid = change(a, 'one', 'ONE');
  const invalid = { file_path: a, patch };
  for (const pair of [[valid, invalid], [invalid, valid]]) {
    const args = { files: [change(b, 'three', 'THREE'), ...pair] };
    expect((await tool.validateBeforePermission(args))?.error).toBeTruthy();
    expect((await tool.execute(args)).success).toBe(false);
    expect(await text(a)).toBe('one\ntwo\n');
    expect(await text(b)).toBe('three\n');
  }
});

it('keeps merged hunk numbering stable through a correction and preview', async () => {
  const a = await fixture('a.txt', 'one\ntwo\n');
  const b = await fixture('b.txt', 'three\n');
  const files = [change(a, 'one', 'ONE'), change(b, 'three', 'THREE'),
    { file_path: a, patch: '--- a.txt\r\n+++ a.txt\r\n@@\r\n-wrong\r\n+TWO\r\n' }];
  const original = structuredClone(files);
  const rejected = await tool.validateBeforePermission({ files });
  expect(rejected?.error).toContain('"file_index":1,"hunk_index":2');
  const retry = { retry_id: retryId(rejected!), corrections: [
    { file_index: 1, hunk_index: 2, patch: '@@\n-two\n+TWO' },
  ] };
  expect(await tool.runPreview(retry, 'retry')).toMatchObject({ edits: 3, files: [{ path: a }, { path: b }] });
  expect(await text(a)).toBe('one\ntwo\n');
  expect((await tool.execute(retry)).success).toBe(true);
  expect(await text(a)).toBe('ONE\nTWO\n');
  expect(await text(b)).toBe('THREE\n');
  expect(files).toEqual(original);
});

it('changes nothing when one patch does not apply', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\n');
  const result = await tool.execute({ files: [change(a, 'one', 'ONE'), change(b, 'absent', 'TWO')] });
  expect(result.success).toBe(false);
  expect(result.error).toContain(b);
  expect(result.error).toContain('No files were changed');
  expect(await text(a)).toBe('one\n');
});

function retryId(result: { error?: string }) {
  const id = result.error?.match(/retry_id: ([\da-f-]+)/)?.[1];
  expect(id).toBeTruthy();
  return id!;
}

it('retains other files and hunks, previews all targets and rechecks them under the commit lock', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\nthree\nfour\n');
  const files = [change(a, 'one', 'ONE'), { file_path: b, patch: '@@\n-two\n+TWO\n@@\n-wrong\n+THREE\n@@\n-four\n+FOUR' }];
  const rejected = await tool.validateBeforePermission({ files });
  expect(rejected?.error).toContain('"file_index":2,"hunk_index":2');
  const retry_id = retryId(rejected!);
  const correction = { file_index: 2, hunk_index: 2, patch: '@@\n-three\n+THREE' };
  const retry = { retry_id, corrections: [correction] };
  for (const corrections of [[], [correction, correction], [{ ...correction, hunk_index: 4 }],
    [{ ...correction, file_index: 0 }], [{ ...correction, patch: correction.patch + '\n@@\n-four\n+4' }]]) {
    expect((await tool.execute({ retry_id, corrections })).success).toBe(false);
  }
  expect((await tool.execute({ ...retry, files })).success).toBe(false);
  const preview = await tool.runPreview(retry, 'retry');
  expect(JSON.stringify(preview)).toContain('ONE');
  expect(JSON.stringify(preview)).toContain('THREE');
  await fs.writeFile(a, 'different\n');
  expect((await tool.execute(retry)).success).toBe(false);
  expect(await text(b)).toBe('two\nthree\nfour\n');
  await fs.writeFile(a, 'one\n');
  expect((await tool.execute({ ...retry })).success).toBe(true);
  expect(await text(a)).toBe('ONE\n');
  expect(await text(b)).toBe('TWO\nTHREE\nFOUR\n');
});

it('requires the same session and agent and fresh read evidence for an unchanged retry', async () => {
  let session = 'first';
  registry.registerInstance('session_manager', { getCurrentSession: () => session } as never);
  const a = await fixture('a.txt', 'one\n', false);
  const retry_id = retryId(await tool.execute(change(a, 'one', 'ONE')));
  expect((await tool.execute({ retry_id })).error).toContain('unread');
  expect(() => tool.resolveRetry({ retry_id }, { agentId: 'other' })).toThrow(/expired/);
  session = 'second';
  expect((await tool.execute({ retry_id })).error).toContain('expired');
  session = 'first';
  reads.trackRead(a, 1, 1);
  expect((await tool.execute({ retry_id })).success).toBe(true);
  expect(await text(a)).toBe('ONE\n');
});

it('changes nothing when one file changed after the edit was prepared', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\n');
  const args = { files: [change(a, 'one', 'ONE'), change(b, 'two', 'TWO')] };
  expect(await tool.validateBeforePermission(args)).toBeNull();
  await fs.writeFile(b, 'someone else\n');
  const result = await tool.execute(args);
  expect(result.success).toBe(false);
  expect(await text(a)).toBe('one\n');
  expect(await text(b)).toBe('someone else\n');
});

it('restores files already written when a later write fails', async () => {
  const a = await fixture('a.txt', 'one\n');
  const locked = path.join(directory, 'locked');
  await fs.mkdir(locked);
  const b = await fixture(path.join('locked', 'b.txt'), 'two\n');
  await fs.chmod(b, 0o444);
  await fs.chmod(locked, 0o555);
  try {
    const result = await tool.execute({ files: [change(a, 'one', 'ONE'), change(b, 'two', 'TWO')] });
    expect(result.success).toBe(false);
    expect(await text(a)).toBe('one\n');
    expect(await text(b)).toBe('two\n');
  } finally {
    await fs.chmod(locked, 0o755);
  }
});

it('recognizes one file listed under two names', async () => {
  const a = await fixture('a.txt', 'one\ntwo\n');
  const alias = path.join(directory, 'alias.txt');
  await fs.symlink(a, alias);
  reads.trackRead(alias, 1, 3);
  const result = await tool.execute({ files: [change(a, 'one', 'ONE'), change(alias, 'two', 'TWO')] });
  expect(result.success).toBe(false);
  expect(await text(a)).toBe('one\ntwo\n');
});

it('names the file whose lines still need reading', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'same\nsame\n', false);
  const result = await tool.execute({
    files: [change(a, 'one', 'ONE'), { file_path: b, patch: '@@ -1,1 +1,1 @@\n-same\n+other' }],
  });
  expect(result.success).toBe(false);
  expect(JSON.stringify(result)).toContain('b.txt');
  expect(await text(a)).toBe('one\n');
});

it.each([
  ['a second target', { file_path: 'x.txt', patch: '@@' }],
  ['a rewrite', { replace_snapshot: 'a'.repeat(24) }],
  ['full output', { show_updated_context: true }],
])('rejects files combined with %s', async (_label, extra) => {
  const a = await fixture('a.txt', 'one\n');
  const result = await tool.execute({ files: [change(a, 'one', 'ONE')], ...extra });
  expect(result.success).toBe(false);
  expect(await text(a)).toBe('one\n');
});

it('previews every file in one diff', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\n');
  const previews: any[] = [];
  stream.subscribe(ActivityEventType.DIFF_PREVIEW, ({ data }) => { previews.push(data); });
  const proposed = await tool.runPreview({ files: [change(a, 'one', 'ONE'), change(b, 'two', 'TWO')] }, 'call');
  expect(proposed).toEqual({ edits: 2, files: [{ path: a, before: 'one\n', after: 'ONE\n' }, { path: b, before: 'two\n', after: 'TWO\n' }] });
  expect(previews).toHaveLength(1);
  const [preview] = previews;
  expect(preview.fileCount).toBe(2);
  expect(preview.patch).toContain('+ONE');
  expect(preview.patch).toContain('+TWO');
});

it('drops every historical patch from compacted arguments but keeps the file names', () => {
  const call = {
    id: 'edit', type: 'function' as const,
    function: { name: 'apply-patch', arguments: { files: [change('a.txt', 'one', 'ONE'), change('b.txt', 'two', 'TWO')] } },
  };
  expect(toolCallHasCompactablePayload(call, tool.argumentCompaction)).toBe(true);
  const compacted = JSON.stringify(compactCompletedToolCall(call, tool.argumentCompaction).call);
  expect(compacted).toContain('a.txt');
  expect(compacted).toContain('b.txt');
  expect(compacted).not.toContain('+ONE');
  expect(compacted).not.toContain('+TWO');
});
