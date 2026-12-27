import React from 'react';
import { describe, expect, it } from 'vitest';
import type { ToolCallTreeNode } from '@shared/index.js';
import { stripAnsi } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { buildTimeline } from '../timeline.js';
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
    [20, '✓ Read 4 files'],
  ])('names what fits into %i columns', (width, row) => {
    expect(drawn(files, width)).toEqual([row]);
  });

  it('keeps the failure count visible and reveals the exit error inside the fold', () => {
    const calls = [files[0]!, {
      id: 'check', toolName: 'bash', arguments: { command: 'npm test' }, status: 'error' as const,
      startTime: 2, error_type: 'command_failed' as const, error: 'Command exited with code 2',
    }];
    expect(drawn(calls, 80)).toEqual(['✓ Ran 1 command (1 failed), read 1 file · application.ts']);
    expect(drawn(calls, 80, true).join('\n')).toContain('Command exited with code 2');
  });

  it('shows agent arrivals once each in order when the group opens', () => {
    const [entry] = buildTimeline({
      messages: [], calls: [read('a.ts'), read('b.ts', { startTime: 4 })],
      marks: ['Browser verification', 'Review'].map((subject, i) => ({
        id: subject, timestamp: i + 2, kind: 'arrival', from: 'message', subject,
      })),
    });
    if (entry?.type !== 'group') throw new Error('Expected one activity group');
    const draw = (open: boolean) => stripAnsi(renderToString(<GroupView group={entry.group} open={open} width={90}/>, { columns: 90 }));
    expect(draw(false)).toBe('✓ Read 2 files, received 2 messages · a.ts, b.ts');
    expect(draw(true)).toMatch(/Read · a.ts.*Message from Browser verification.*Message from Review.*Read · b.ts/s);
    expect(draw(true).match(/Message from/g)).toHaveLength(2);
  });

  it('lists its calls once it is open, each to be opened by itself', () => {
    expect(drawn([files[0]!, { ...files[1]!, expanded: true }], 60, true)).toEqual([
      '✓ Read 2 files · application.ts, view.ts', '  ✓ Read · application.ts', '  ✓ Read · view.ts', '    ↳ text of view.ts',
    ]);
  });
});
