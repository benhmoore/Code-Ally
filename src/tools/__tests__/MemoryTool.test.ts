/**
 * MemoryTool unit tests
 *
 * Verifies argument validation, action routing onto a real MemoryService
 * (wired through a scoped registry), graceful handling when the service is
 * absent, and subtext rendering.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MemoryTool } from '../MemoryTool.js';
import { MemoryService } from '../../services/MemoryService.js';
import { ActivityStream } from '../../services/ActivityStream.js';

function contextWith(service: MemoryService | null) {
  return {
    registryScope: {
      get: (name: string) => (name === 'memory_service' ? service : null),
    },
  } as any;
}

describe('MemoryTool', () => {
  let tool: MemoryTool;
  let service: MemoryService;
  let memoryDir: string;
  let ctx: any;

  beforeEach(async () => {
    tool = new MemoryTool(new ActivityStream());
    memoryDir = join(tmpdir(), `code-ally-memtool-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    service = new MemoryService({ memoryDir, now: () => '2026-01-01T00:00:00.000Z' });
    await service.initialize();
    ctx = contextWith(service);
  });

  afterEach(async () => {
    await fs.rm(memoryDir, { recursive: true, force: true });
  });

  describe('validateArgs', () => {
    it('rejects an unknown action', () => {
      expect(tool.validateArgs({ action: 'frobnicate' })?.valid).toBe(false);
    });

    it('requires name/description/type/body for save', () => {
      expect(tool.validateArgs({ action: 'save', name: 'x' })?.valid).toBe(false);
    });

    it('rejects an invalid type for save', () => {
      const result = tool.validateArgs({ action: 'save', name: 'x', description: 'd', type: 'nope', body: 'b' });
      expect(result?.valid).toBe(false);
    });

    it.each(['update', 'delete', 'list'])('has no action called %s', action => {
      expect(tool.validateArgs({ action, name: 'x', description: 'd', type: 'project', body: 'b' })?.error).toContain('save, forget, recall');
    });

    it('requires a name for forget and nothing for recall', () => {
      expect(tool.validateArgs({ action: 'forget' })?.valid).toBe(false);
      expect(tool.validateArgs({ action: 'forget', name: 'x' })).toBeNull();
      expect(tool.validateArgs({ action: 'recall' })).toBeNull();
    });

    it('accepts a well-formed save', () => {
      expect(tool.validateArgs({ action: 'save', name: 'x', description: 'd', type: 'project', body: 'b' })).toBeNull();
    });
  });

  describe('execution', () => {
    const run = (args: Record<string, unknown>, context = ctx) => tool.execute(args, undefined, undefined, false, false, context);
    const save = (name: string, description: string) => run({ action: 'save', name, description, type: 'project', body: `${description}.` });

    it('saves a memory', async () => {
      const result = await save('use-npm', 'npm only');
      expect(result).toMatchObject({ success: true, action: 'saved' });
      expect((await service.recall({ name: 'use-npm' }))[0]!.body).toBe('npm only.');
    });

    it('replaces the memory with the same name', async () => {
      await save('release-day', 'Releases go out on Thursdays');
      const result = await save('release-day', 'Releases go out on Tuesdays');
      expect(result).toMatchObject({ action: 'updated', content: 'Memory updated: release-day' });
      expect((await service.list()).map(({ description }) => description)).toEqual(['Releases go out on Tuesdays']);
    });

    it('names an older memory on the same topic, and only then', async () => {
      await save('release-day', 'Releases go out on Thursdays');
      expect((await save('database', 'Postgres runs in a container')).content).toBe('Memory saved: database');
      const { content } = await save('tuesday-release-day', 'Releases go out on Tuesdays');
      expect(content).toContain('- release-day (project): Releases go out on Thursdays');
      expect(content).not.toContain('database');
    });

    it('recalls by relevance, with the day it was saved', async () => {
      await save('npm-tooling', 'use npm not yarn');
      await save('release-day', 'Releases go out on Thursdays');
      const result = await run({ action: 'recall', query: 'npm' });
      expect(result).toMatchObject({ success: true, count: 1 });
      expect(result.content).toBe('## npm-tooling (project, saved 2026-01-01)\nuse npm not yarn\n\nuse npm not yarn.');
    });

    it('recalls the whole index without a name or query', async () => {
      expect((await run({ action: 'recall' })).content).toBe('No memories yet.');
      await save('a', 'first');
      await save('b', 'second');
      expect(await run({ action: 'recall' })).toMatchObject({ count: 2, content: '- a (project): first\n- b (project): second' });
    });

    it('forgets a memory and errors when it is missing', async () => {
      await save('temp', 'short-lived');
      expect((await run({ action: 'forget', name: 'temp' })).success).toBe(true);
      expect(await service.list()).toEqual([]);
      expect((await run({ action: 'forget', name: 'temp' })).success).toBe(false);
    });

    it('fails cleanly when the memory service is unavailable', async () => {
      const result = await run({ action: 'recall' }, contextWith(null));
      expect(result.success).toBe(false);
      expect(result.error).toContain('Memory service is not available');
    });

    it('surfaces validation errors from the service as validation_error', async () => {
      // Bypasses validateArgs (called by the orchestrator, not execute) to hit the service guard.
      const result = await tool.execute(
        { action: 'save', name: '!!!', description: 'd', type: 'project', body: 'b' },
        undefined, undefined, false, false, ctx,
      );
      expect(result.success).toBe(false);
      expect(result.error_type).toBe('validation_error');
    });
  });

  it.each([
    [{ action: 'save', name: 'use-npm', description: 'some verbose prose from the model' }, 'saved use-npm'],
    [{ action: 'forget', name: 'use-npm' }, 'forgot use-npm'],
    [{ action: 'recall', name: 'use-npm' }, 'recalled use-npm'],
    [{ action: 'recall', query: 'npm' }, 'recalled npm'],
    [{ action: 'recall' }, 'recalled all'],
  ])('describes %j in a few fixed words', (args, subtext) => {
    expect(tool.formatSubtext(args)).toBe(subtext);
  });
});
