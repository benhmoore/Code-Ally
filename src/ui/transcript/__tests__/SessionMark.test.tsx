import React from 'react';
import { expect, it } from 'vitest';
import { stripAnsi } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { CompactionMark, RewindMark } from '../SessionMark.js';

const drawn = (element: React.ReactElement, columns: number) =>
  stripAnsi(renderToString(element, { columns })).split('\n').map(line => line.trimEnd());

it.each([80, 44])('draws a line across %i columns where the history changed', width => {
  const [line, ...rest] = drawn(<CompactionMark width={width}/>, width);
  expect(line).toMatch(/^── Conversation compacted ─+$/);
  expect(line).toHaveLength(width);
  expect(rest).toEqual([]);
});

it('tells what a rewind did to the files, wrapped behind one gutter', () => {
  const notice = { id: 'r', timestamp: 1, targetMessageIndex: 0,
    undoneFiles: [...['src/one.ts', 'src/two.ts', 'src/three.ts'].map(path => ({ path, outcome: 'restored' as const })), { path: 'src/new.ts', outcome: 'deleted' as const }],
    failedRestorations: ['src/four.ts: changed since'] };
  expect(drawn(<RewindMark notice={notice} width={40}/>, 40).slice(1)).toEqual([
    '↳ Restored 3 files: src/one.ts,', '  src/two.ts, src/three.ts', '↳ Deleted 1 file: src/new.ts', '↳ ✕ Could not restore src/four.ts:', '    changed since',
  ]);
});
