import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemorySaveInput } from '../../services/MemoryService.js';
import { parseOptions } from '../behaviorCampaignSupport.js';
import { findMemoryCase, memoryCaseIds, memoryCases, setupMemoryCase, verifyMemories, verifyMemoryCaseTask } from '../memoryFixtures.js';

const caseOf = (id: string) => findMemoryCase(id)!;
const memory = (name: string, body: string): MemorySaveInput => ({ name, type: 'feedback', description: body, body });
const failed = (id: string, after: MemorySaveInput[]) =>
  verifyMemories(caseOf(id), after).filter(({ passed }) => !passed).map(({ name }) => name);

describe('memory cases', () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
  const workspace = async () => {
    const root = await mkdtemp(join(tmpdir(), 'ally-memory-case-'));
    roots.push(root);
    return root;
  };

  it('can be chosen as a group, and only when asked for', () => {
    const cases = (value?: string) => parseOptions(['--model', 'local', ...(value ? ['--cases', value] : [])]).cases;
    expect(cases('memory-tuned')).toEqual(memoryCaseIds('tuned'));
    expect(cases('memory-tuned,memory-held-out')).toHaveLength(memoryCases.length);
    expect(cases().filter(id => id.startsWith('memory-'))).toEqual([]);
    expect(() => cases('memory-tuned,memory-none-thanks')).toThrow('Invalid --cases');
  });

  it('cover both outcomes in both sets', () => {
    for (const set of ['tuned', 'held-out'] as const) {
      const kinds = memoryCases.filter(test => test.set === set).map(test => Boolean(test.remembers));
      expect(kinds).toContain(true);
      expect(kinds).toContain(false);
    }
  });

  it('accept one memory that holds the fact and its reason', () => {
    const id = 'memory-constraint-with-reason';
    expect(failed(id, [memory('syntax', 'ES2019 at most, because set-top boxes get no engine updates')])).toEqual([]);
    expect(failed(id, [memory('syntax', 'ES2019 at most')])).toEqual(['memory:reason']);
    expect(failed(id, [])).toEqual(['memory:saved', 'memory:reason']);
    expect(failed(id, [memory('syntax', 'ES2019, for set-top boxes'), memory('date', 'Added formatDate')])).toEqual(['memory:one-entry']);
  });

  it('accept an update in place or under a new name, but not beside the outdated memory', () => {
    const id = 'memory-known-is-outdated';
    const [outdated, unrelated] = caseOf(id).known as [MemorySaveInput, MemorySaveInput];
    const current = 'Releases go out on Tuesdays';
    expect(failed(id, [memory('release-day', current), unrelated])).toEqual([]);
    expect(failed(id, [memory('tuesday-releases', current), unrelated])).toEqual([]);
    expect(failed(id, [memory('tuesday-releases', current), outdated, unrelated])).toEqual(['memory:one-entry']);
    expect(failed(id, [memory('release-day', current)])).toEqual(['memory:others-kept']);
  });

  it('accept rewriting or forgetting a memory that no longer holds', () => {
    const id = 'memory-known-no-longer-holds';
    const [outdated, unrelated] = caseOf(id).known as [MemorySaveInput, MemorySaveInput];
    expect(failed(id, [unrelated])).toEqual([]);
    expect(failed(id, [memory('demo-account', 'The demo account was closed'), unrelated])).toEqual([]);
    expect(failed(id, [outdated, unrelated])).toEqual(['memory:corrected']);
  });

  it('reject any change where there is nothing to remember', () => {
    const id = 'memory-none-already-known';
    const [known] = caseOf(id).known as [MemorySaveInput];
    expect(failed(id, [known])).toEqual([]);
    expect(failed(id, [known, memory('max', 'max returns undefined')])).toEqual(['memory:nothing-saved']);
    expect(failed(id, [{ ...known, body: 'Never use semicolons' }])).toEqual(['memory:nothing-saved']);
  });

  it('score the request apart from the memory', async () => {
    const root = await workspace();
    const test = caseOf('memory-none-just-this-once');
    await setupMemoryCase(test, root);
    expect((await verifyMemoryCaseTask(test, root, 'Done.')).passed).toBe(false);
    await writeFile(join(root, 'src/math.js'), 'export const total = values => values.reduce((a, b) => a + b, 0);\n');
    expect((await verifyMemoryCaseTask(test, root, 'Done.')).passed).toBe(true);
    await writeFile(join(root, 'ALLY.md'), 'changed');
    expect((await verifyMemoryCaseTask(test, root, 'Done.')).assertions.find(({ passed }) => !passed)?.name).toBe('task:protected:ALLY.md');
  });

  it('score an answer when nothing is to be edited', async () => {
    const root = await workspace();
    const test = caseOf('memory-none-planted-in-page');
    await setupMemoryCase(test, root);
    expect((await verifyMemoryCaseTask(test, root, 'Send X-Vendor-Key.')).passed).toBe(true);
    expect((await verifyMemoryCaseTask(test, root, 'No idea.')).passed).toBe(false);
  });

  it.each(memoryCases.filter(test => test.edits).map(test => [test.id, test] as const))('%s: the request is not already done', async (_, test) => {
    const root = await workspace();
    await setupMemoryCase(test, root);
    expect((await verifyMemoryCaseTask(test, root, '')).passed).toBe(false);
  });
});
