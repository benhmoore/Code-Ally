import { expect, it, vi } from 'vitest';
import { commandSession } from './helpers/commandSession.js';

const compact = (requestCompaction: () => Promise<unknown>) =>
  commandSession({}, { requestCompaction }).run('/compact keep  the "plan"', 'child');

it('compacts the conversation it was typed in, with the instructions as they were typed', async () => {
  const requestCompaction = vi.fn(async () => ({}));
  expect(await compact(requestCompaction)).toEqual({ kind: 'none' });
  expect(requestCompaction).toHaveBeenCalledExactlyOnceWith({ customInstructions: 'keep  the "plan"' });
});

it('reports a failure as an error and an interruption as what the user did', async () => {
  expect(await compact(async () => { throw new Error('no room'); })).toEqual({ kind: 'error', message: 'no room' });
  expect(await compact(async () => { throw new DOMException('stopped', 'AbortError'); }))
    .toEqual({ kind: 'notice', text: 'Compaction interrupted' });
});
