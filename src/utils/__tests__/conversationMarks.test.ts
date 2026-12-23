import { describe, expect, it } from 'vitest';
import type { ConversationMark, Message } from '../../types/index.js';
import { isMarkRecord, markRecord, marksOf, placedMarks } from '../conversationMarks.js';

const READABLE: ConversationMark[] = [
  { kind: 'interrupted', text: 'Interrupted.' },
  { kind: 'compaction' },
  { kind: 'rewind', undoneFiles: [{ path: 'a.ts', outcome: 'restored' }] },
  { kind: 'task', callId: 'call', status: 'error', endTime: 1, error: 'Failed' },
  { kind: 'arrival', from: 'agent', subject: 'Child', status: 'done' },
];
const saved = (marks: unknown): Message => ({ id: 'm', role: 'system', content: '', timestamp: 5, metadata: { persistent: true, marks: marks as ConversationMark[] } });

describe('marks read from a saved conversation', () => {
  it('keeps every kind that Ally writes', () => {
    expect(marksOf(saved(READABLE))).toEqual(READABLE);
    expect(placedMarks([saved(READABLE)]).map(({ kind }) => kind)).toEqual(['interrupted', 'compaction', 'rewind', 'arrival']);
  });

  it.each([
    'text', 5, {}, [null], ['text'], [{}], [{ kind: 'from a later version' }], [{ kind: 'toString' }], [{ kind: 'interrupted' }],
    [{ kind: 'rewind', undoneFiles: 'a.ts' }], [{ kind: 'rewind', undoneFiles: [null] }], [{ kind: 'rewind', undoneFiles: [{ path: 'a.ts', outcome: 'lost' }] }], [{ kind: 'arrival', from: 'agent' }], [{ kind: 'arrival', from: 'agent', subject: 'x', status: 'lost' }],
    [{ kind: 'task', callId: 'call', status: 'running', endTime: 1 }], [{ kind: 'task', callId: 'call', status: 'done' }],
  ])('leaves out what it cannot read: %j', damaged => {
    expect(marksOf(saved(damaged))).toEqual([]);
    // It still is no message for the model.
    expect(isMarkRecord(saved(damaged))).toBe(true);
  });

  it('keeps the others beside a damaged one', () => {
    expect(marksOf(saved([null, { kind: 'compaction' }]))).toEqual([{ kind: 'compaction' }]);
    expect(isMarkRecord(markRecord({ kind: 'compaction' }))).toBe(true);
    expect(isMarkRecord({ role: 'system', content: '' })).toBe(false);
  });
});
