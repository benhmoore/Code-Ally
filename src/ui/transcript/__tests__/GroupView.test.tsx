import React from 'react';
import { describe, expect, it } from 'vitest';
import type { ToolCallTreeNode } from '@shared/index.js';
import { stripAnsi } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { GroupView } from '../GroupView.js';
import { describeGroup } from '../groups.js';

const read = (name: string, more: Partial<ToolCallTreeNode> = {}): ToolCallTreeNode => ({
  id: name, toolName: 'read', arguments: { file_path: `src/${name}` }, target: name, status: 'success', startTime: 1, output: `text of ${name}`, ...more,
});
const drawn = (calls: ToolCallTreeNode[], width: number, open = false) =>
  stripAnsi(renderToString(<GroupView group={describeGroup(calls)} open={open} width={width}/>, { columns: width }))
    .split('\n').map(line => line.trimEnd());

describe('GroupView', () => {
  const files = ['application.ts', 'view.ts', 'store.ts', 'types.ts'].map(name => read(name));

  it.each([
    [100, '✓ Read 4 files · application.ts, view.ts, store.ts +1'],
    [44, '✓ Read 4 files · application.ts, view.ts +2'],
    [30, '✓ Read 4 files · applicati… +3'],
    [20, '✓ Read 4 files.'],
  ])('names what fits into %i columns', (width, row) => {
    expect(drawn(files, width)).toEqual([row]);
  });

  it('lists its calls once it is open, each to be opened by itself', () => {
    expect(drawn([files[0]!, { ...files[1]!, expanded: true }], 60, true)).toEqual([
      '✓ Read 2 files · application.ts, view.ts', '  ✓ Read · application.ts', '  ✓ Read · view.ts', '    ↳ text of view.ts',
    ]);
  });
});
