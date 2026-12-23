import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ToolCallState } from '@shared/index.js';
import { stripAnsi } from '@utils/terminalText.js';
import { mount, renderToString, settle } from '../../components/__tests__/helpers/keys.js';
import { layoutRow, Row } from '../Row.js';

const call = (more: Partial<ToolCallState> = {}): ToolCallState =>
  ({ id: 'a', toolName: 'bash', arguments: { command: 'x' }, status: 'success', startTime: 0, ...more });
const rowsOf = (state: ToolCallState, width: number) =>
  stripAnsi(renderToString(<Row call={state} width={width}/>, { columns: width })).split('\n').map(line => line.trimEnd());
const LONG = 'npm run a-task-with-a-name-that-never-fits -- --with "several arguments" --and --flags --that --go --on --and --on';

describe('Row', () => {
  it.each([
    [100, '◌ Awaiting approval · Bash · npm run a-task-with-a-name-that-never-fits -- --with "several argument…'],
    [44, '◌ Awaiting approval · Bash · npm run a-task…'],
    [30, '◌ Awaiting approval · Bash'],
  ])('keeps the word and the name whole at %i columns', (width, row) => {
    expect(rowsOf(call({ status: 'awaiting_user', target: LONG }), width)).toEqual([row]);
  });

  it('moves a long name to a row of its own rather than cutting it', () => {
    const asking = call({ status: 'awaiting_user', toolName: 'permission-demonstration', target: 'write a file' });
    expect(rowsOf(asking, 44)).toEqual(['◌ Awaiting approval', '  Permission Demonstration · write a file']);
    expect(rowsOf(asking, 30)).toEqual(['◌ Awaiting approval', '  Permission Demonstration']);
  });

  it.each([
    [100, '✓ Read · configuration.ts · Find out where the settings of the connection are r… · 1,204 lines · 31s'],
    [44, '✓ Read · configuration.… · 1,204 lines · 31s'],
    [30, '✓ Read · configuration.ts · F…'],
  ])('gives counts and time the room behind the target at %i columns', (width, row) => {
    expect(rowsOf(call({
      toolName: 'read', target: 'configuration.ts · Find out where the settings of the connection are read',
      result: { success: true, error: '', total_lines: 1204 }, executionStartTime: 0, endTime: 31_000,
    }), width)).toEqual([row]);
  });

  it('shows the time of a running call after two seconds, and lets it run', async () => {
    const start = Date.now();
    const state = call({ status: 'executing', target: 'Run tests', executionStartTime: start - 1_200 });
    const app = mount(<Row call={state} width={60}/>);
    await settle(60);
    expect(app.frame()).toMatch(/Bash · Run tests\s*$/);
    await vi.waitFor(() => expect(app.frame()).toMatch(/Run tests · 2s/), { timeout: 2000 });
  });

  it('counts no lines when a read returned none', () => {
    expect(rowsOf(call({ toolName: 'read', target: 'a.ts', result: { success: true, error: '', total_lines: 0 } }), 60)).toEqual(['✓ Read · a.ts']);
  });

  it('counts changed lines and marks a background command', () => {
    expect(rowsOf(call({ toolName: 'write', target: 'a.ts',
      diffPreview: { oldContent: 'a\n', newContent: 'b\nc\n', filePath: 'src/a.ts', operationType: 'write' } }), 60)).toEqual(['✓ Write · a.ts · +2 −1']);
    expect(rowsOf(call({ target: 'Serve', arguments: { command: 'x', run_in_background: true } }), 60)).toEqual(['✓ Bash · Serve · background']);
  });

  it('lets a notice speak without a tool name', () => {
    expect(rowsOf(call({ toolName: 'cleanup-call', hideToolName: true, target: 'Cleared 3 results' }), 60)).toEqual(['✓ Cleared 3 results']);
  });
});

describe('layoutRow', () => {
  it('drops an item that a whole target needs the room of', () => {
    const trailing = [{ text: 'a-long-model-name' }];
    expect(layoutRow({ name: 'Agent', target: 'Fixture parallel child 1', trailing }, 40)).toMatchObject({ target: 'Fixture parallel child 1', trailing: [] });
    expect(layoutRow({ name: 'Agent', target: 'Investigate every service of the project', trailing }, 40)).toMatchObject({ trailing });
  });

  it('drops the last item first', () => {
    const trailing = [{ text: '120 lines' }, { text: '31s' }];
    const layout = (width: number) => layoutRow({ name: 'Read', target: 'a-long-file-name-that-does-not-fit.ts', trailing }, width);
    expect(layout(50)).toMatchObject({ trailing, target: 'a-long-file-name-that-do…' });
    expect(layout(34)).toMatchObject({ trailing: [trailing[0]], target: 'a-long-file-na…' });
    expect(layout(24)).toMatchObject({ trailing: [], target: 'a-long-file-name…' });
  });

  it('leaves out a target that would say nothing', () => {
    expect(layoutRow({ name: 'Read', target: 'a-long-file-name.ts' }, 9).target).toBe('');
    expect(layoutRow({ name: 'Read', target: 'a' }, 8).target).toBe('a');
  });
});
