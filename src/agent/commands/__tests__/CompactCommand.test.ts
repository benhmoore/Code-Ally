import { expect, it, vi } from 'vitest';
import { CompactCommand } from '../CompactCommand.js';

const run = (requestCompaction: () => Promise<unknown>) =>
  new CompactCommand().execute(['keep', 'the', 'plan'], [], {} as never, { route: { agent: { requestCompaction } } } as never);

it('compacts the conversation it was typed in, with the instructions', async () => {
  const requestCompaction = vi.fn(async () => ({}));
  expect(await run(requestCompaction)).toEqual({ handled: true, response: '' });
  expect(requestCompaction).toHaveBeenCalledExactlyOnceWith({ customInstructions: 'keep the plan' });
});

it('reports a failure as an error and an interruption as what the user did', async () => {
  expect((await run(async () => { throw new Error('no room'); })).response).toBe('Error compacting conversation: no room');
  const interrupted = await run(async () => { throw new DOMException('stopped', 'AbortError'); });
  expect(interrupted.confirmation).toBe('Compaction interrupted');
});
