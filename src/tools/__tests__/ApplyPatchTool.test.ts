import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool } from '../ApplyPatchTool.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ReadStateManager } from '../../services/ReadStateManager.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import * as fileChecks from '../../utils/fileCheckUtils.js';
import { fileMutationCoordinator } from '../../services/FileMutationCoordinator.js';
import { toModelToolResult } from '../../utils/toolResultContent.js';
import { ReadCache, snapshotId } from '../../services/ReadCache.js';
import { ReadTool } from '../ReadTool.js';
import { PatchManager } from '../../services/PatchManager.js';

describe('ApplyPatchTool', () => {
  let directory: string;
  let tool: ApplyPatchTool;
  let reads: ReadStateManager;
  let registry: ServiceRegistry;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ally-apply-patch-'));
    registry = ServiceRegistry.getInstance();
    registry['_services'].clear();
    reads = new ReadStateManager();
    registry.registerInstance('read_state_manager', reads);
    tool = new ApplyPatchTool(new ActivityStream());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    registry['_services'].clear();
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function fixture(content = 'alpha\nbeta\ngamma\n'): Promise<string> {
    const file = path.join(directory, 'file.txt');
    await fs.writeFile(file, content);
    return file;
  }

  it.each([
    ['invalid UTF-8', Buffer.from([0xff])],
    ['NUL source', Buffer.from('old\0\n')],
    ['encoded surrogate', Buffer.from([0xed, 0xa0, 0x80])],
  ])('rejects %s without altering original bytes', async (_label, bytes) => {
    const file = await fixture();
    await fs.writeFile(file, bytes);
    reads.trackRead(file, 1, 3);
    const result = await tool.execute({ file_path: file, patch: '@@ -1,1 +1,1 @@\n-old\n+new' });
    expect(result.success).toBe(false);
    expect(await fs.readFile(file)).toEqual(bytes);
  });

  it.each(['\0', '\ud800', '\udc00'])('rejects invalid patch text %j before mutation', async invalid => {
    const file = await fixture('old\n');
    reads.trackRead(file, 1, 1);
    const result = await tool.execute({ file_path: file, patch: `@@ -1,1 +1,1 @@\n-old\n+${invalid}` });
    expect(result.success).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('old\n');
  });

  it.each(['\0', '\ud800', '\udc00'])('rejects escaped repair producing invalid text %j', async invalid => {
    const file = await fixture('old\n');
    reads.trackRead(file, 1, 1);
    const patch = JSON.stringify(`@@ -1,1 +1,1 @@\n-old\n+${invalid}`);
    const result = await tool.execute({ file_path: file, patch });
    expect(result.success).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('old\n');
  });

  it('retains valid BOM, CRLF, literal replacement characters and Unicode through edit and undo', async () => {
    const source = '\ufeffhead\r\nold � café\r\ntail\r\n';
    const file = await fixture(source);
    reads.trackRead(file, 1, 3);
    const patches = new PatchManager({
      getSessionId: () => 'unicode-test',
      sessionsDir: path.join(directory, 'sessions'),
    });
    await patches.initialize();
    registry.registerInstance('patch_manager', patches);
    const result = await tool.execute({ file_path: file, patch: '@@ -2,1 +2,1 @@\n-old � café\n+new � 東京' });
    expect(result.success).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe(source.replace('old � café', 'new � 東京'));
    expect((await patches.undoOperationsSinceTimestamp(0)).success).toBe(true);
    expect(await fs.readFile(file)).toEqual(Buffer.from(source));
  });

  it('explains where to put a rewrite without accepting source as the snapshot token', async () => {
    const file = await fixture('original');
    const result = await tool.execute({ file_path: file, replace_snapshot: 'replacement text' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('24-character');
    expect(result.error).toContain('in patch');
    expect(await fs.readFile(file, 'utf8')).toBe('original');
  });

  it('binds full rewrites to an admitted complete read in the same scope and exact current bytes', async () => {
    registry.registerInstance('read_cache', new ReadCache());
    const file = await fixture('before\nsecond');
    const read = new ReadTool(new ActivityStream());
    const args = { file_path: file, patch: 'after\n', replace_snapshot: snapshotId('before\nsecond') };
    await read.execute({ file_path: file, limit: 1 });
    expect((await tool.execute(args)).success).toBe(false);
    const result = await read.execute({ file_path: file });
    expect(result.content).toContain(`replace_snapshot="${args.replace_snapshot}"`);
    expect((await tool.execute({ ...args }, undefined, undefined, false, false, { agentId: 'other' })).success).toBe(false);
    await fs.writeFile(file, 'changed\nsecond');
    expect((await tool.execute({ ...args })).success).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('changed\nsecond');
    await fs.writeFile(file, 'before\nsecond');
    const edited = await tool.execute({ ...args });
    expect(edited.success).toBe(true);
    expect(edited.diff).toContain('+after');
    expect(await fs.readFile(file, 'utf8')).toBe('after\n');
  });

  it('applies a patch after the exact target region was read', async () => {
    const file = await fixture();
    reads.trackRead(file, 1, 3);

    const result = await tool.execute({
      file_path: file,
      patch: '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma',
    });

    expect(result.success).toBe(true);
    expect(result.hunks_applied).toBe(1);
    expect(result.diff).toContain('+BETA');
    expect(await fs.readFile(file, 'utf-8')).toBe('alpha\nBETA\ngamma\n');
  });

  it('initializes an observed existing empty file and undo preserves the empty path', async () => {
    const file = await fixture('');
    const context = { agentId: 'empty-owner' };
    const args = { file_path: file, patch: '@@ -0,0 +1,1 @@\n+export const café = "東京";\n' };
    expect((await tool.execute(args, undefined, undefined, false, false, context)).success).toBe(false);
    const read = new ReadTool(new ActivityStream());
    expect((await read.execute({ file_path: file }, undefined, undefined, false, false, context)).success).toBe(true);
    expect(reads.validateLinesRead(file, 1, 1, 'other-agent').success).toBe(false);
    const patches = new PatchManager({
      getSessionId: () => 'empty-test',
      sessionsDir: path.join(directory, 'sessions'),
    });
    await patches.initialize();
    registry.registerInstance('patch_manager', patches);
    const result = await tool.execute(args, undefined, undefined, false, false, context);
    expect(result.success, result.error).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('export const café = "東京";\n');
    expect((await patches.undoOperationsSinceTimestamp(0)).success).toBe(true);
    expect(await fs.readFile(file)).toEqual(Buffer.alloc(0));
  });

  it('rejects an unread target without changing the file', async () => {
    const file = await fixture();
    reads.trackRead(file, 1, 1);

    const result = await tool.execute({
      file_path: file,
      patch: '@@ -2,1 +2,1 @@\n-beta\n+BETA',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('unread lines 2-2');
    expect(result.suggestion).toContain('offset=2');
    expect(result.suggestion).toContain('add unchanged lines');
    expect(await fs.readFile(file, 'utf-8')).toBe('alpha\nbeta\ngamma\n');
  });

  it('names every unread region at once', async () => {
    const file = await fixture();
    reads.trackRead(file, 2, 2);
    const result = await tool.execute({
      file_path: file,
      patch: '@@ -1,1 +1,1 @@\n-alpha\n+ALPHA\n@@ -3,1 +3,1 @@\n-gamma\n+GAMMA',
    });
    expect(result.error).toContain('unread lines 1-1, 3-3');
    expect(result.suggestion).toContain('offset=1');
    expect(result.suggestion).toContain('offset=3');
  });

  it('reports that no earlier hunks were applied when a later hunk fails', async () => {
    const original = 'alpha\nbeta\ngamma\n';
    const file = await fixture(original);
    reads.trackRead(file, 1, 3);
    const result = await tool.execute({
      file_path: file,
      patch: '@@ -1,1 +1,1 @@\n-alpha\n+ALPHA\n@@ -3,1 +3,1 @@\n-missing\n+GAMMA',
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Edit rejected before writing');
    expect(result.error).not.toContain('retry only this hunk');
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('leaves the file unchanged when individually matching hunks overlap', async () => {
    const original = 'first anchor\nsecond line\nthird anchor\nfourth line\n';
    const file = await fixture(original);
    reads.trackRead(file, 1, 4);
    const result = await tool.execute({
      file_path: file,
      patch:
        '@@ -1,3 +1,3 @@\n first anchor\n-second line\n+SECOND\n third anchor\n@@ -3,2 +3,2 @@\n third anchor\n-fourth line\n+FOURTH',
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Resubmit the whole patch');
    // Correcting one hunk cannot merge two.
    expect(result.error).not.toContain('retry_id');
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('accepts unique exact context despite a stale line hint', async () => {
    const file = await fixture('prefix\ntarget\nold\n');
    reads.trackRead(file, 1, 1);

    const result = await tool.execute({
      file_path: file,
      patch: '@@ -1,2 +1,2 @@\n target\n-old\n+new',
    });

    expect(result.success).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('prefix\ntarget\nnew\n');
  });

  it('accepts an unread replacement that quotes a unique, distinctive line', async () => {
    const file = await fixture('const first = 1;\nconst second = 2;\n');
    const result = await tool.execute({
      file_path: file,
      patch: '@@ -9,1 +9,1 @@\n-const second = 2;\n+const second = 3;',
    });
    expect(result.success, result.error).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('const first = 1;\nconst second = 3;\n');
  });

  it.each([
    ['repeated', 'const same = 1;\nconst same = 1;\n', 'const same = 1;'],
    ['trivial', 'const first = 1;\n      }\n', '      }'],
  ])('still requires a read to replace a %s line', async (_kind, source, line) => {
    const file = await fixture(source);
    const result = await tool.execute({
      file_path: file, patch: `@@ -2,1 +2,1 @@\n-${line}\n+changed`,
    });
    expect(result.error).toContain('unread lines 2-2');
    expect(await fs.readFile(file, 'utf8')).toBe(source);
  });

  it('still requires a read when only the line number disambiguates', async () => {
    const file = await fixture('target\nold\ntarget\nold\n');
    const result = await tool.execute({ file_path: file, patch: '@@ -1,2 +1,2 @@\n target\n-old\n+new' });
    expect(result.error).toContain('unread lines 1-2');
  });

  it('preserves file bytes and read evidence after rejecting inexact whitespace', async () => {
    const original = 'payload = """\n  value\n"""\n';
    const file = await fixture(original);
    reads.trackRead(file, 1, 3);
    const before = reads.getReadState(file);
    const result = await tool.execute({
      file_path: file,
      patch: '@@ -2,1 +2,1 @@\n- value\n+ changed',
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Edit rejected before writing');
    expect(await fs.readFile(file, 'utf8')).toBe(original);
    expect(reads.getReadState(file)).toEqual(before);
  });

  it('invalidates old reads and can deliberately track returned updated content', async () => {
    const file = await fixture();
    reads.trackRead(file, 1, 3, 'agent-a');
    reads.trackRead(file, 1, 3, 'agent-b');

    const first = await tool.execute(
      {
        file_path: file,
        patch: '@@ -2,1 +2,1 @@\n-beta\n+BETA',
        show_updated_context: true,
      },
      undefined,
      undefined,
      false,
      false,
      { agentId: 'agent-a' }
    );

    expect(first.success).toBe(true);
    expect(first.updated_content).toBe('alpha\nBETA\ngamma\n');
    expect(first._non_truncatable).toBe(true);
    expect(toModelToolResult(first).updated_content).toBe(first.updated_content);
    expect(reads.getReadState(file, 'agent-a')).toEqual([{ start: 1, end: 4 }]);
    expect(reads.getReadState(file, 'agent-b')).toBeNull();
  });

  it('does not grant read credit for updated content outside the output allowance', async () => {
    const original = 'alpha\n' + 'unobserved source text\n'.repeat(2000);
    const file = await fixture(original);
    reads.trackRead(file, 1, 1);
    const result = await tool.execute(
      {
        file_path: file,
        patch: '@@ -1,1 +1,1 @@\n-alpha\n+ALPHA',
        show_updated_context: true,
      },
      'bounded-patch',
      undefined,
      false,
      false,
      {
        outputBudget: { limitTokens: 500, maxResultTokensByCallId: new Map([['bounded-patch', 500]]) },
      }
    );
    expect(result.success).toBe(true);
    expect(result.updated_content).toBeUndefined();
    expect(result.system_reminder).toContain('omitted');
    expect(reads.getReadState(file)).toEqual([{ start: 1, end: 1 }]);
    expect(await fs.readFile(file, 'utf8')).toBe(original.replace('alpha', 'ALPHA'));
  });

  it('does not authorize a snapshot superseded during post-write checking', async () => {
    const file = await fixture();
    reads.trackRead(file, 1, 1);
    vi.spyOn(fileChecks, 'checkFilesAfterModification').mockImplementationOnce(async () => {
      await fileMutationCoordinator.run(file, async () => {
        await fs.writeFile(file, 'another writer\n');
        reads.clearFile(file);
      });
      return null;
    });
    const result = await tool.execute({
      file_path: file,
      patch: '@@ -1,1 +1,1 @@\n-alpha\n+ALPHA',
      show_updated_context: true,
    });
    expect(result.success).toBe(true);
    expect(result.updated_content).toBe('ALPHA\nbeta\ngamma\n');
    expect(result._non_truncatable).toBe(true);
    expect(reads.getReadState(file)).toBeNull();
    expect(await fs.readFile(file, 'utf8')).toBe('another writer\n');
  });

  it('transforms the editing agent read evidence and invalidates every other scope', async () => {
    const file = await fixture();
    reads.trackRead(file, 1, 3, 'agent-a');
    reads.trackRead(file, 1, 3, 'agent-b');

    const executeAsAgent = (patch: string) =>
      tool.execute({ file_path: file, patch }, undefined, undefined, false, false, { agentId: 'agent-a' });
    const first = await executeAsAgent('@@ -2,1 +2,1 @@\n-beta\n+BETA');
    expect(first.success).toBe(true);
    expect(reads.getReadState(file, 'agent-a')).toEqual([{ start: 1, end: 3 }]);
    expect(reads.getReadState(file, 'agent-b')).toBeNull();

    const second = await executeAsAgent('@@ -2,1 +2,1 @@\n-BETA\n+final');
    expect(second.success).toBe(true);
    expect(await fs.readFile(file, 'utf-8')).toBe('alpha\nfinal\ngamma\n');
  });

  it('allows multiple non-overlapping patches after one complete read', async () => {
    const file = await fixture('one\ntwo\nthree\nfour\n');
    reads.trackRead(file, 1, 4, 'agent-a');
    const executeAsAgent = (patch: string) =>
      tool.execute({ file_path: file, patch }, undefined, undefined, false, false, { agentId: 'agent-a' });

    expect((await executeAsAgent('@@ -1,1 +1,2 @@\n-one\n+ONE\n+inserted')).success).toBe(true);
    expect(reads.getReadState(file, 'agent-a')).toEqual([{ start: 1, end: 5 }]);

    expect((await executeAsAgent('@@ -5,1 +5,1 @@\n-four\n+FOUR')).success).toBe(true);
    expect(await fs.readFile(file, 'utf-8')).toBe('ONE\ninserted\ntwo\nthree\nFOUR\n');
  });

  it('has one compact existing-file mutation contract', () => {
    const definition = tool.getFunctionDefinition().function;
    expect(tool.name).toBe('apply-patch');
    expect(definition.parameters.required).toBeUndefined();
    expect(definition.parameters.properties.files?.items).toMatchObject({ required: ['file_path', 'patch'] });
    expect(definition.parameters.properties).not.toHaveProperty('edits');
    expect(definition.parameters.properties).not.toHaveProperty('overwrite');
  });

  it('rejects missing files and points creation to write', async () => {
    const result = await tool.execute({
      file_path: path.join(directory, 'missing.txt'),
      patch: '@@ -0,0 +1,1 @@\n+new',
    });
    expect(result.success).toBe(false);
    expect(result.suggestion).toContain('write');
  });
});
