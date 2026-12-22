import { expect, it } from 'vitest';
import type { Message } from '../../types/index.js';
import { agentProgress } from '../agentProgress.js';
import { combineFileDiffs, createUnifiedDiff } from '../../utils/diffUtils.js';

const request = (id: string, name: string, args: Record<string, unknown>): Message => ({
  role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
});
const receipt = (id: string, status: 'success' | 'error', diff?: string): Message => ({
  role: 'tool', content: '', tool_call_id: id,
  metadata: { tool_status: { [id]: status }, ...(diff && { tool_result: { [id]: { diff } } }) },
});

it('reports edits with their diff, full check commands, time and context', () => {
  const both = combineFileDiffs([
    { label: 'a.ts', diff: createUnifiedDiff('one\n', 'ONE\n-- two\n', 'a.ts') },
    { label: 'b.ts', diff: createUnifiedDiff('-- three\n', '', 'b.ts') },
  ]);
  const command = `npm test -- ${'src/very/long/path.test.ts '.repeat(12)}--reporter=verbose`;
  const { summary } = agentProgress([
    request('edit', 'apply-patch', { files: [{ file_path: 'src/a.ts', patch: '' }, { file_path: 'src/b.ts', patch: '' }] }),
    receipt('edit', 'success', both),
    request('new', 'write', { file_path: 'src/c.ts', content: 'x\ny\n' }),
    receipt('new', 'success'),
    request('failed', 'write', { file_path: 'src/never.ts', content: 'x' }),
    receipt('failed', 'error'),
    request('check', 'bash', { command }),
    receipt('check', 'error'),
  ], undefined, { durationMs: 65_000, contextTokens: 12_345 });

  expect(summary).toContain('Time: 1m 5s, 4 tool calls, about 12,345 tokens of context');
  expect(summary).toContain('- src/a.ts +2 -1');
  expect(summary).toContain('- src/b.ts +0 -1');
  expect(summary).toContain('- src/c.ts +2 -0');
  expect(summary).not.toContain('never.ts');
  expect(summary).toContain(`- error ${command}`);
  expect(summary).toMatch(/```diff\n--- a\/src\/a\.ts[^]*\+ONE[^]*\+\+\+ b\/src\/c\.ts[^]*\+y\n```/);
});

it('points to the files when the edits are too large or not fully recorded', () => {
  const content = 'line of text\n'.repeat(2000);
  const large = agentProgress([request('a', 'write', { file_path: 'big.ts', content }), receipt('a', 'success')]);
  expect(large.summary).toContain('- big.ts +2000 -0');
  expect(large.summary).toContain('Review the listed files directly');
  expect(large.summary.length).toBeLessThan(500);

  const unknown = agentProgress([request('a', 'apply-patch', { file_path: 'x.ts', patch: '' }), receipt('a', 'success')]);
  expect(unknown.summary).toContain('- x.ts\n');
  expect(unknown.summary).not.toContain('```');
});

it('says nothing about an agent that used no tools', () => {
  expect(agentProgress([{ role: 'assistant', content: 'Hello' }]).summary).toBe('');
});
