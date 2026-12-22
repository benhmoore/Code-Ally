import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalQueue } from '../ApprovalQueue.js';
import type { ToolCall, ToolResult } from '../../types/index.js';

const queues: ApprovalQueue[] = [];
afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.cancel();
});

const ok: ToolResult = { success: true, content: 'done', error: '' };
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id, type: 'function', function: { name, arguments: args },
});
const shell = (command: string) => call('shell', 'bash', { command });
const edit = (...files: string[]) => call('edit', 'apply-patch', files.length === 1
  ? { file_path: files[0], patch: '@@' }
  : { files: files.map(file_path => ({ file_path, patch: '@@' })) });

/** Parks a call the way a real permission prompt does. */
async function pending(item: ToolCall, reason?: string) {
  const queue = new ApprovalQueue(() => {});
  queues.push(queue);
  let approve!: () => void;
  const answered = new Promise<void>(resolve => { approve = resolve; });
  const receipt = await queue.run(item, async gate => {
    gate.onPrompt('request', item.function.arguments, false, reason);
    gate.signal.addEventListener('abort', approve);
    await answered;
    await gate.beforeExecution();
    return { ...ok };
  });
  return { queue, receipt, approve };
}
const mayRun = (queue: ApprovalQueue, item: ToolCall) => queue.independent(item, item.function.arguments, false);

describe('work beside a pending call', () => {
  it.each(['npm test', 'curl https://example.com', 'npm run lint -- --fix-dry-run', 'cat src/other.ts'])(
    'allows an edit to a file that "%s" does not name', async command => {
      const { queue } = await pending(shell(command));
      expect(mayRun(queue, edit('src/a.ts'))).toBe(true);
    }
  );

  it.each([
    'cat src/a.ts', 'cp ./src/a.ts /tmp', 'rm -rf src', 'rm -rf src/', 'tar cf out.tar .', 'cat src/*.ts',
    `cat ${process.cwd()}/src/a.ts`, 'git commit -am done', 'npm test && git push', 'cd src; cat A.TS',
  ])('holds an edit to a file that "%s" uses', async command => {
    const { queue } = await pending(shell(command));
    expect(mayRun(queue, edit('src/a.ts'))).toBe(false);
  });

  it('compares every file of a combined edit', async () => {
    const { queue } = await pending(edit('src/a.ts', 'src/b.ts'));
    expect(mayRun(queue, edit('src/c.ts', 'src/d.ts'))).toBe(true);
    expect(mayRun(queue, edit('src/c.ts', 'src/b.ts'))).toBe(false);
    expect(queue.hasPendingEdit(edit('./src/b.ts'), edit('./src/b.ts').function.arguments)).toBe(true);
  });

  it('never lets a second command overtake the first', async () => {
    const { queue } = await pending(shell('npm test'));
    expect(mayRun(queue, shell('npm run lint'))).toBe(false);
  });
});

it('tells the model why approval was needed', async () => {
  const { receipt } = await pending(shell('npm test'), 'Runs project\n  scripts.');
  expect(receipt.error).toBe('Awaiting user approval. Reason: Runs project scripts.');
});

it('reports files edited while an approved command waited', async () => {
  const { queue, approve } = await pending(shell('npm test'));
  await queue.run(edit('src/a.ts'), async () => ok);
  await queue.run(edit('src/failed.ts'), async () => ({ success: false, error: 'no match' }));
  approve();
  const delivered: ToolResult[] = [];
  await queue.drain(true, undefined, async (_call, result) => { delivered.push(result); });
  expect(delivered).toHaveLength(1);
  expect(delivered[0]!.warning).toContain('src/a.ts');
  expect(delivered[0]!.warning).not.toContain('src/failed.ts');
});
