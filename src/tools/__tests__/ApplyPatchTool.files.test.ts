import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool } from '../ApplyPatchTool.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ReadStateManager } from '../../services/ReadStateManager.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import React from 'react';
import { renderToString } from 'ink';
import { stripAnsi } from '../../utils/terminalText.js';
import { DiffDisplay } from '../../ui/components/DiffDisplay.js';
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
  registry['_descriptors'].clear();
  reads = new ReadStateManager();
  registry.registerInstance('read_state_manager', reads);
  stream = new ActivityStream();
  tool = new ApplyPatchTool(stream);
});

afterEach(async () => {
  vi.restoreAllMocks();
  registry['_services'].clear();
  registry['_descriptors'].clear();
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

it('changes nothing when one patch does not apply', async () => {
  const a = await fixture('a.txt', 'one\n');
  const b = await fixture('b.txt', 'two\n');
  const result = await tool.execute({ files: [change(a, 'one', 'ONE'), change(b, 'absent', 'TWO')] });
  expect(result.success).toBe(false);
  expect(result.error).toContain(b);
  expect(result.error).toContain('No files were changed');
  expect(await text(a)).toBe('one\n');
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
  const emit = vi.spyOn(tool as any, 'emitDiffPreview');
  await tool.previewChanges({ files: [change(a, 'one', 'ONE'), change(b, 'two', 'TWO')] }, 'call');
  expect(emit).toHaveBeenCalledTimes(1);
  const preview = emit.mock.calls[0]!.at(-1) as { patch: string; fileCount: number };
  expect(preview.fileCount).toBe(2);
  expect(preview.patch).toContain('+ONE');
  expect(preview.patch).toContain('+TWO');

  // Each file keeps its own heading.
  const shown = stripAnsi(renderToString(
    React.createElement(DiffDisplay, { oldContent: '', newContent: '', filePath: a, ...preview })
  ));
  expect(shown).toContain('2 files');
  expect(shown).toMatch(/a\.txt[\s\S]*ONE[\s\S]*b\.txt[\s\S]*TWO/);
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
