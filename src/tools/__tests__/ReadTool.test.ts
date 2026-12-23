/**
 * Tests for ReadTool
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ReadTool } from '@tools/ReadTool.js';
import { tokenCounter } from '@services/TokenCounter.js';
import { renderToolResult } from '../../utils/toolResultContent.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ReadCache } from '@services/ReadCache.js';
import { ReadStateManager } from '@services/ReadStateManager.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('ReadTool', () => {
  let activityStream: ActivityStream;
  let readTool: ReadTool;
  let tempDir: string;
  let testFile: string;
  let registry: ServiceRegistry;

  beforeEach(async () => {
    activityStream = new ActivityStream();
    readTool = new ReadTool(activityStream);
    registry = ServiceRegistry.getInstance();
    registry['_services'].clear();
    registry['_descriptors'].clear();
    registry.registerInstance('read_cache', new ReadCache());
    registry.registerInstance('read_state_manager', new ReadStateManager());

    // Create temp directory and test file
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'read-tool-test-'));
    testFile = path.join(tempDir, 'test.txt');
    await fs.writeFile(testFile, 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\n');
  });

  afterEach(async () => {
    // Clean up temp directory
    await fs.rm(tempDir, { recursive: true, force: true });
    registry['_services'].clear();
    registry['_descriptors'].clear();
  });

  describe('basic properties', () => {
    it('should have correct name', () => {
      expect(readTool.name).toBe('read');
    });

    it('should not require confirmation', () => {
      expect(readTool.requiresConfirmation({})).toBe(false);
    });

    it('should have function definition', () => {
      const def = readTool.getFunctionDefinition();
      expect(def.function.name).toBe('read');
      expect(def.function.parameters.required).toContain('file_path');
    });
  });

  describe('execute', () => {
    it.each([['a\nb\n', 2], ['a\nb', 2], ['a\n\n', 2], ['\n', 1], ['', 1]])('counts the lines of %j', async (content, lines) => {
      await fs.writeFile(testFile, content);
      const result = await readTool.execute({ file_path: testFile });
      expect(result.total_lines).toBe(lines);
      expect(result.content).toContain(`[${lines} line${lines === 1 ? '' : 's'}]`);
      expect(String(result.display_content).split('\n')).toHaveLength(lines);
    });

    it('checks formatted output against the conversation allowance without a batch', async () => {
      const { ContextBudgetService } = await import('@services/ContextBudgetService.js');
      const budgets = new ContextBudgetService();
      registry.registerInstance('context_budget', budgets);
      budgets.publish('agent-a', {
        contextWindow: 16_384, estimatedInput: 0, outputReserve: 2_048, safetyReserve: 819,
        triggerBudget: 13_107, targetBudget: 10_800, fixedOverhead: 3_450, requestOnlyOverhead: 0,
        usableBudget: 9_657, domainBudget: 5_794, retainedTailBudget: 3_476, checkpointBudget: 2_318,
        maxToolResultTokens: 40, maxToolBatchTokens: 40, shouldCompact: false,
      });
      const cache = vi.spyOn(registry.get('read_cache')!, 'record');
      const result = await readTool.execute(
        { file_path: testFile, offset: 1, limit: 1 }, 'read-1', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('Not even one line fits');
      expect(cache).not.toHaveBeenCalled();
      expect(registry.get('read_state_manager')!.getReadState(testFile, 'agent-a')).toBeNull();
    });

    it('does not record reads rejected by the formatted-output allowance', async () => {
      const cache = vi.spyOn(registry.get('read_cache')!, 'record');
      const result = await readTool.execute(
        { file_path: testFile, offset: 1, limit: 1 }, 'bounded-read', undefined, false, false,
        { outputBudget: {
          limitTokens: 1,
          maxResultTokensByCallId: new Map([['bounded-read', 1]]),
        } },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('output allowance');
      expect(cache).not.toHaveBeenCalled();
      expect(registry.get('read_state_manager')!.validateLinesRead(testFile, 1, 1).success).toBe(false);
      expect((await readTool.execute({ file_path: testFile, offset: 1, limit: 1 })).success).toBe(true);
      expect(registry.get('read_state_manager')!.validateLinesRead(testFile, 1, 1).success).toBe(true);
    });

    it('returns the lines that fit, credits only those, and says where to continue', async () => {
      const file = path.join(tempDir, 'long.ts');
      await fs.writeFile(file, Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i};`).join('\n'));
      const read = (args: object, callId: string) => readTool.execute({ file_path: file, ...args }, callId, undefined, false, false, {
        agentId: 'agent-a',
        outputBudget: { limitTokens: 1_000, maxResultTokensByCallId: new Map([[callId, 500]]) },
      });
      const first = await read({}, 'one');
      expect(first.success).toBe(true);
      expect(tokenCounter.count(renderToolResult(first))).toBeLessThanOrEqual(500);
      const shown = first.total_lines as number;
      expect(shown).toBeGreaterThan(10);
      expect(first.content).toContain(`continue with offset=${shown + 1}]`);
      expect(first.content).not.toContain('Snapshot');
      const state = registry.get('read_state_manager')!;
      expect(state.validateLinesRead(file, 1, shown, 'agent-a').success).toBe(true);
      expect(state.validateLinesRead(file, shown + 1, shown + 1, 'agent-a').success).toBe(false);

      // The unseen remainder must not be answered from the cache.
      const rest = await read({ offset: shown + 1, limit: 300 }, 'two');
      expect(rest.content).toContain(`export const value${shown} = ${shown};`);
      expect(rest.content).toContain(`limit=${300 - (rest.total_lines as number)}]`);
      const again = await read({}, 'three');
      expect(again.content).toContain('export const value0 = 0;');
    });

    it('should read single file', async () => {
      const result = await readTool.execute({
        file_path: testFile,
      });

      expect(result.success).toBe(true);
      expect(result.content).toContain('Line 1');
      expect(result.content).toContain('Line 5');
      expect(result.files_read).toBe(1);
    });

    it('attaches an oversized image downscaled with its aspect ratio instead of refusing it', async () => {
      const { default: sharp } = await import('sharp');
      const imagePath = path.join(tempDir, 'screenshot.png');
      await sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 10, g: 120, b: 200 } } })
        .png()
        .toFile(imagePath);

      const result = await readTool.execute({ file_path: imagePath });

      expect(result.success).toBe(true);
      expect(result.images).toHaveLength(1);
      expect(result.content).toContain('original 3000x1500');
      expect(result.content).toContain('delivered 2000x1000');
      expect(result.content).toContain('downscaled');
    });

    it('attaches a small image without resizing it', async () => {
      const { default: sharp } = await import('sharp');
      const imagePath = path.join(tempDir, 'icon.png');
      await sharp({ create: { width: 40, height: 20, channels: 3, background: { r: 0, g: 0, b: 0 } } })
        .png()
        .toFile(imagePath);

      const result = await readTool.execute({ file_path: imagePath });

      expect(result.success).toBe(true);
      expect(result.images).toHaveLength(1);
      expect(result.content).toContain('delivered 40x20');
    });

    it('rejects multiple paths in one argument', async () => {
      const testFile2 = path.join(tempDir, 'test2.txt');
      await fs.writeFile(testFile2, 'File 2 content\n');

      const result = await readTool.execute({
        file_path: [testFile, testFile2],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('one file path');
      expect(result.suggestion).toContain('one read per path');
      expect(result.suggestion).toContain('known-small');
    });

    it('accepts a small read within its shared output allowance', async () => {
      const result = await readTool.execute(
        { file_path: testFile },
        'read-over-budget',
        undefined,
        false,
        false,
        {
          outputBudget: {
            limitTokens: 1_000,
            maxResultTokensByCallId: new Map([['read-over-budget', 500]]),
          },
        },
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('Line 5');
    });

    it('should include line numbers', async () => {
      const result = await readTool.execute({
        file_path: testFile,
      });

      expect(result.success).toBe(true);
      // Line numbers should be present (padded to 6 chars)
      expect(result.content).toMatch(/\s+1\t/);
      expect(result.content).toMatch(/\s+2\t/);
    });

    it('should respect limit parameter', async () => {
      const result = await readTool.execute({
        file_path: testFile,
        limit: 2,
      });

      expect(result.success).toBe(true);
      expect(result.content).toContain('Line 1');
      expect(result.content).toContain('Line 2');
      expect(result.content).not.toContain('Line 3');
    });

    it('should respect offset parameter', async () => {
      const result = await readTool.execute({
        file_path: testFile,
        offset: 3, // Start from line 3
      });

      expect(result.success).toBe(true);
      expect(result.content).not.toContain('Line 1');
      expect(result.content).not.toContain('Line 2');
      expect(result.content).toContain('Line 3');
    });

    it('reads an exceptionally long line in bounded column slices', async () => {
      const longLineFile = path.join(tempDir, 'single-line.json');
      await fs.writeFile(longLineFile, `{"payload":"${Array.from({ length: 30_000 }, (_, i) => i).join(',')}"}`);

      const broad = await readTool.execute({ file_path: longLineFile });
      expect(broad.success).toBe(false);
      expect(broad.error).toContain('Not even one line fits');
      expect(broad.suggestion).toContain('column_offset');

      const firstSlice = await readTool.execute({
        file_path: longLineFile,
        offset: 1,
        limit: 1,
        column_offset: 0,
        column_limit: 200,
      });
      expect(firstSlice.success).toBe(true);
      expect(firstSlice.content).toContain('[Showing columns 0-200');
      expect(firstSlice.content).toContain('{"payload":"');
      expect(firstSlice.content!.length).toBeLessThan(500);

      const secondSlice = await readTool.execute({
        file_path: longLineFile,
        offset: 1,
        limit: 1,
        column_offset: 200,
        column_limit: 200,
      });
      expect(secondSlice.success).toBe(true);
      expect(secondSlice.content).toContain('[Showing columns 200-400');

      const readStateManager = registry.get('read_state_manager')!;
      expect(readStateManager.validateLinesRead(longLineFile, 1, 1).success).toBe(false);
    });

    it('does not split Unicode code points at column boundaries', async () => {
      const unicodeFile = path.join(tempDir, 'unicode.txt');
      await fs.writeFile(unicodeFile, 'a😀b');

      const result = await readTool.execute({
        file_path: unicodeFile,
        offset: 1,
        limit: 1,
        column_offset: 1,
        column_limit: 1,
      });

      expect(result.success).toBe(true);
      expect(result.content).toMatch(/1\t😀$/);
      expect(result.content).not.toContain('�');
    });

    it('deduplicates covered lines but preserves new lines and partial column boundaries', async () => {
      const read = (offset: number, limit: number, column_limit?: number) =>
        readTool.execute({ file_path: testFile, offset, limit, column_limit });
      await read(1, 4, 2);
      expect((await read(1, 3)).content).toContain('Line 3');
      expect((await read(2, 2)).content).toContain('File unchanged');
      expect((await read(3, 2)).content).toContain('Line 4');
    });

    it('replays cached tail reads against their actual line range', async () => {
      const tailFile = path.join(tempDir, 'tail.txt');
      await fs.writeFile(tailFile, 'Line 1\nLine 2\nLine 3\nLine 4');
      const readStateManager = registry.get('read_state_manager')!;
      const first = await readTool.execute({ file_path: tailFile, offset: -2, limit: 2 });
      expect(first.success).toBe(true);
      expect(first.content).toContain('Line 3');
      expect(first).toMatchObject({ display_content: '     3\tLine 3\n     4\tLine 4', total_lines: 2 });

      // Keep the read cache but clear authorization state so the cache-hit path
      // must reconstruct the exact range it represents.
      readStateManager.reset();
      const cached = await readTool.execute({ file_path: tailFile, offset: -2, limit: 2 });
      expect(cached.content).toContain('File unchanged since last read');
      expect(cached).toMatchObject({ display_content: 'Unchanged since it was last read', total_lines: 0 });
      expect(readStateManager.validateLinesRead(tailFile, 3, 4).success).toBe(true);
      expect(readStateManager.validateLinesRead(tailFile, 1, 2).success).toBe(false);
    });

    it('should handle non-existent file', async () => {
      const result = await readTool.execute({
        file_path: path.join(tempDir, 'nonexistent.txt'),
      });

      expect(result.success).toBe(false); // Tool fails when ALL files fail
      expect(result.error).toBeDefined();
      expect(result.error).toBe(`File not found: ${path.join(tempDir, 'nonexistent.txt')}`);
    });

    it('should require file_path parameter', async () => {
      const result = await readTool.execute({});

      expect(result.success).toBe(false);
      expect(result.error).toContain('file_path');
      expect(result.error_type).toBe('validation_error');
    });

    it('should reject an array file_path', async () => {
      const result = await readTool.execute({
        file_path: [],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('one file path');
    });

    it('should detect binary files', async () => {
      const binaryFile = path.join(tempDir, 'binary.bin');
      // Write binary content with null bytes
      await fs.writeFile(binaryFile, Buffer.from([0x00, 0x01, 0x02, 0xff]));

      const result = await readTool.execute({
        file_path: binaryFile,
      });

      expect(result.success).toBe(true);
      expect(result.content).toContain('Binary file');
      expect(result.display_content).toBe('Binary file, not shown');
    });

    it('should only deduplicate unchanged reads within the same agent scope', async () => {
      const firstAgentRead = await readTool.execute(
        { file_path: testFile },
        undefined,
        undefined,
        false,
        false,
        { agentId: 'agent-a' }
      );
      expect(firstAgentRead.success).toBe(true);
      expect(firstAgentRead.content).toContain('Line 1');

      const secondAgentRead = await readTool.execute(
        { file_path: testFile },
        undefined,
        undefined,
        false,
        false,
        { agentId: 'agent-b' }
      );
      expect(secondAgentRead.success).toBe(true);
      expect(secondAgentRead.content).toContain('Line 1');
      expect(secondAgentRead.content).not.toContain('File unchanged since last read');

      const sameAgentRead = await readTool.execute(
        { file_path: testFile },
        undefined,
        undefined,
        false,
        false,
        { agentId: 'agent-b' }
      );
      expect(sameAgentRead.success).toBe(true);
      expect(sameAgentRead.content).toContain('File unchanged since last read');
    });

    it('re-reads when the cached content is no longer in the active conversation', async () => {
      // Fake owning agent: the cache stub is only truthful while the tool
      // result message that carried the content remains in active context.
      const activeMessages: Array<{
        role: string;
        tool_call_id?: string;
        content: string;
        metadata?: { contentEvicted?: boolean };
      }> = [];
      registry.registerInstance('agent', {
        getConversationManager: () => ({ getMessages: () => activeMessages }),
      } as any);

      const first = await readTool.execute(
        { file_path: testFile }, 'call-1', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(first.content).toContain('Line 1');
      activeMessages.push({ role: 'tool', tool_call_id: 'call-1', content: 'carried content' });

      const second = await readTool.execute(
        { file_path: testFile }, 'call-2', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(second.content).toContain('File unchanged since last read');

      // Compaction removes the carrying message from active context: the stub
      // would now lie, so the tool must serve the full content again.
      activeMessages.length = 0;
      const third = await readTool.execute(
        { file_path: testFile }, 'call-3', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(third.content).toContain('Line 1');
      expect(third.content).not.toContain('File unchanged since last read');

      // The fresh read re-primes deduplication under its own tool call.
      activeMessages.push({ role: 'tool', tool_call_id: 'call-3', content: 'carried content' });
      const fourth = await readTool.execute(
        { file_path: testFile }, 'call-4', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(fourth.content).toContain('File unchanged since last read');

      // Eviction stubs the carrying message in place: the content is gone even
      // though the message still exists, so the stub must not be served.
      activeMessages[0] = {
        role: 'tool',
        tool_call_id: 'call-3',
        content: '[Tool output evicted to reclaim context]',
        metadata: { contentEvicted: true },
      };
      const fifth = await readTool.execute(
        { file_path: testFile }, 'call-5', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(fifth.content).toContain('Line 1');
      expect(fifth.content).not.toContain('File unchanged since last read');
    });

    it('sizes reads against usable space, not the raw context window', async () => {
      const { ContextBudgetService } = await import('@services/ContextBudgetService.js');
      const budgets = new ContextBudgetService();
      registry.registerInstance('context_budget', budgets);
      registry.registerInstance('token_manager', {
        getContextSize: () => 16_384,
        getCurrentTokenCount: () => 0,
      } as any);

      const bigFile = path.join(tempDir, 'big.txt');
      // One long line keeps line-number formatting overhead small: the full
      // response fits the fallback cap (3276), but not the retained cap (2054).
      await fs.writeFile(bigFile, 'const value = compute(input, options); '.repeat(250));

      // Without a published budget the legacy window fraction applies (20% of
      // 16k = 3276 tokens), so this file is allowed.
      const permissive = await readTool.execute(
        { file_path: bigFile }, 'call-1', undefined, false, false, { agentId: 'agent-a' },
      );
      expect(permissive.success).toBe(true);

      // With a realistic 16k budget most of the window is fixed overhead, so
      // the same read no longer fits the space that can actually be retained.
      // Published per agent: agent-a above keeps the fallback, proving scoping.
      budgets.publish('agent-b', {
        contextWindow: 16_384, estimatedInput: 0, outputReserve: 2_048, safetyReserve: 819,
        triggerBudget: 13_107, targetBudget: 10_800, fixedOverhead: 7_400, requestOnlyOverhead: 0, usableBudget: 5_707,
        domainBudget: 3_424, retainedTailBudget: 2_054, checkpointBudget: 1_370,
        maxToolResultTokens: 2_054, maxToolBatchTokens: 2_054, shouldCompact: false,
      });

      // The same line is refused with actionable guidance under the tighter
      // per-agent retained-tail budget.
      const restricted = await readTool.execute(
        { file_path: bigFile }, 'call-2', undefined, false, false, { agentId: 'agent-b' },
      );
      expect(restricted.success).toBe(false);
      expect(restricted.error).toContain('2054-token output allowance');
      expect(restricted.suggestion).toContain('column_limit');
    });

    it('shows the start of an oversized broad read and points to search or the next offset', async () => {
      const { ContextBudgetService } = await import('@services/ContextBudgetService.js');
      const budgets = new ContextBudgetService();
      registry.registerInstance('context_budget', budgets);
      registry.registerInstance('token_manager', {
        getContextSize: () => 16_384,
        getCurrentTokenCount: () => 0,
      } as any);
      budgets.publish('agent-a', {
        contextWindow: 16_384, estimatedInput: 0, outputReserve: 2_048, safetyReserve: 819,
        triggerBudget: 13_107, targetBudget: 10_800, fixedOverhead: 3_450, requestOnlyOverhead: 0, usableBudget: 9_657,
        domainBudget: 5_794, retainedTailBudget: 3_476, checkpointBudget: 2_318,
        maxToolResultTokens: 1_738, maxToolBatchTokens: 1_738, shouldCompact: false,
      });

      const bigFile = path.join(tempDir, 'big.js');
      await fs.writeFile(bigFile, 'const value = compute(input, options);\n'.repeat(400));

      const result = await readTool.execute(
        { file_path: bigFile }, 'call-1', undefined, false, false, { agentId: 'agent-a' },
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('Grep for what you need, or continue with offset=');
      expect(tokenCounter.count(renderToolResult(result))).toBeLessThanOrEqual(1_738);
    });

    it('should track read state in the reading agent scope only', async () => {
      const readStateManager = registry.get('read_state_manager')!;

      await readTool.execute(
        { file_path: testFile, limit: 2 },
        undefined,
        undefined,
        false,
        false,
        { agentId: 'agent-a' }
      );

      expect(readStateManager.validateLinesRead(testFile, 1, 2, 'agent-a').success).toBe(true);
      expect(readStateManager.validateLinesRead(testFile, 1, 2, 'agent-b').success).toBe(false);
    });
  });
});
