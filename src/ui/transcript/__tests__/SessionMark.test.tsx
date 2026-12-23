import React from 'react';
import { expect, it } from 'vitest';
import type { PlacedMark } from '@utils/conversationMarks.js';
import type { ConversationArrival } from '@shared/index.js';
import { stripAnsi } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { SessionMark } from '../SessionMark.js';

const drawn = (mark: object, columns: number) =>
  stripAnsi(renderToString(<SessionMark mark={{ id: 'm', timestamp: 1, ...mark } as PlacedMark} width={columns}/>, { columns }))
    .split('\n').map(line => line.trimEnd());

it.each([80, 44])('draws a line across %i columns where the history changed', width => {
  const [line, ...rest] = drawn({ kind: 'compaction' }, width);
  expect(line).toMatch(/^── Conversation compacted ─+$/);
  expect(line).toHaveLength(width);
  expect(rest).toEqual([]);
});

it('tells what a rewind did to the files, wrapped behind one gutter', () => {
  const undoneFiles = [...['src/one.ts', 'src/two.ts', 'src/three.ts'].map(path => ({ path, outcome: 'restored' })), { path: 'src/new.ts', outcome: 'deleted' }];
  expect(drawn({ kind: 'rewind', undoneFiles, failedRestorations: ['src/four.ts: changed since'] }, 40).slice(1)).toEqual([
    '↳ Restored 3 files: src/one.ts,', '  src/two.ts, src/three.ts', '↳ Deleted 1 file: src/new.ts', '↳ ✕ Could not restore src/four.ts:', '    changed since',
  ]);
  expect(drawn({ kind: 'rewind', undoneFiles: [], failedRestorations: [] }, 40)).toHaveLength(1);
});

it('says in one row what began or redirected a turn', () => {
  const arrival = (more: Omit<ConversationArrival, 'kind'>, columns = 80) => drawn({ kind: 'arrival', ...more }, columns);
  expect(arrival({ from: 'agent', status: 'done', subject: 'Fixture child' })).toEqual(['↳ Agent finished · Fixture child']);
  expect(arrival({ from: 'agent', status: 'error', subject: 'Fixture child' })).toEqual(['↳ Agent failed · Fixture child']);
  expect(arrival({ from: 'command', status: 'done', subject: 'npm\n  test' })).toEqual(['↳ Background command ended · npm test']);
  expect(arrival({ from: 'message', subject: 'Fixture child' })).toEqual(['↳ Message from Fixture child']);
  expect(arrival({ from: 'command', status: 'error', subject: 'npm run test -- --coverage' }, 40)).toEqual(['↳ Background command failed · npm run t…']);
});

it('tells an interruption from a failure, and how to take changes back', () => {
  expect(drawn({ kind: 'interrupted', text: 'Interrupted.' }, 80)).toEqual(['⊘ Interrupted.']);
  expect(drawn({ kind: 'interrupted', text: 'No reply for 5m.', failed: true }, 80)).toEqual(['✕ No reply for 5m.']);
  expect(drawn({ kind: 'interrupted', text: 'Interrupted.', changedFiles: true }, 120)[0]).toContain('/undo');
});
