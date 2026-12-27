import React from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, ToolCallState, ToolCallTreeNode } from '@shared/index.js';
import { TerminalInputStream } from '@utils/terminalInput.js';
import { MOUSE_TRACKING_ENABLE } from '@utils/terminal.js';
import { stripAnsi } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { CopyMarksContext, createCopyMarks } from '../../contexts/CopyMarksContext.js';
import { PointerProvider } from '../../contexts/PointerContext.js';
import { parseRendered, selectedText } from '../../utils/textSelection.js';
import { CallView } from '../Details.js';

const call = (more: Partial<ToolCallTreeNode> = {}): ToolCallTreeNode => ({
  id: 'a', toolName: 'read', arguments: { description: 'Read config' }, status: 'success',
  output: 'line one of the file\nline two of the file', startTime: 1, endTime: 2, ...more,
});
const raw = (state: ToolCallTreeNode, { width = 80, config }: { width?: number; config?: Partial<Config> } = {}) =>
  renderToString(<CallView call={state} width={width} config={config}/>, { columns: width });
const drawn = (...args: Parameters<typeof raw>) => stripAnsi(raw(...args)).split('\n').map(line => line.trimEnd()).join('\n');

describe('the output of a command the user ran', () => {
  const ran = (lines: number, more: Partial<ToolCallTreeNode> = {}) => drawn(call({
    toolName: 'bash', arguments: { command: 'seq' }, userCommand: true,
    output: Array.from({ length: lines }, (_, index) => `row ${index + 1}`).join('\n'), ...more,
  }));

  it('is shown without being asked for, up to twelve rows', () => {
    expect(ran(12)).toContain('row 12');
    expect(ran(12)).not.toContain('more');
    expect(ran(15)).not.toContain('row 13');
    expect(ran(15)).toContain('↓ 3 more · ctrl+o shows all');
  });

  it('is shown whole once opened, and not at all when it was folded', () => {
    expect(ran(15, { expanded: true })).toContain('row 15');
    expect(ran(15, { expanded: true })).not.toContain('more');
    expect(ran(15, { expanded: false })).not.toContain('row 1');
  });

  it('is all there is to see of a short one that failed', () => {
    const failed = { status: 'error', error: 'Exited with code 1' } as const;
    expect(ran(2, failed)).toBe('✕ Bash\n  ↳ row 1\n    row 2\n  ↳ Exited with code 1');
    expect(ran(15, failed)).toMatch(/ctrl\+o shows all\n {2}↳ Exited with code 1$/);
    expect(ran(2, { ...failed, expanded: false })).toBe('✕ Bash\n  ↳ Exited with code 1 · ctrl+o details');
  });
});

describe('CallView', () => {
  it('says how a call ended even while its tool is collapsed', () => {
    for (const [status, error_type, word] of [
      ['awaiting_user', 'permission_pending', 'Waiting for you'],
      ['denied', 'permission_denied', 'Denied'],
      ['cancelled', 'approval_cancelled', 'Withdrawn'],
      ['cancelled', 'approval_conflict', 'Skipped'],
      ['scheduled', undefined, 'Queued'],
    ] as const) expect(drawn(call({ status, error_type, collapsed: true }))).toContain(word);
  });

  it.each([
    ['closed', {}, undefined, false],
    ['closed by the user', { expanded: false }, undefined, false],
    ['opened', { expanded: true }, undefined, true],
    ['collapsed by its tool and opened', { expanded: true, collapsed: true }, undefined, true],
    ['made to be read', { alwaysShowFullOutput: true }, undefined, true],
    ['shown under the full output setting', { collapsed: true }, { show_full_tool_output: true }, true],
  ] as const)('shows the output of a call that is %s: %o', (_, more, config, shown) => {
    expect(drawn(call(more), { config }).includes('line two of the file')).toBe(shown);
  });

  it('puts one gutter in front of output and keeps its indentation', () => {
    expect(drawn(call({ expanded: true, output: '\n  indented\nnot\n\n' })).split('\n').slice(1)).toEqual(['  ↳   indented', '    not']);
  });

  it('limits previews by wrapped rows and leaves full details available', () => {
    const search = call({ toolName: 'grep', expanded: true, output: 'match '.repeat(150) + 'last match' });
    const preview = stripAnsi(renderToString(<CallView call={search} width={38} preview/>, { columns: 38 }));
    expect(preview.trimEnd().split('\n')).toHaveLength(14); // header, 12 rows, hint
    expect(preview).toContain('ctrl+o shows all');
    expect(preview).not.toContain('last match');
    expect(drawn(search)).toContain('last match');
  });

  it('shows all of a long output once it is open', () => {
    const output = Array.from({ length: 300 }, (_, index) => `line ${index}`).join('\n');
    expect(drawn(call({ expanded: true, output })).split('\n')).toHaveLength(301);
  });

  describe('a failure', () => {
    const failed = (error: string, more: Partial<ToolCallState> = {}) =>
      call({ status: 'error', error, output: undefined, target: 'Run tests', toolName: 'bash', ...more });

    it('is told in full where three rows are enough', () => {
      const error = 'The command could not start because the program it names is not installed on this computer';
      expect(drawn(failed(error), { width: 100 })).toBe(`✕ Bash · Run tests\n  ↳ ${error}`);
    });

    it('points to the rest of a long one', () => {
      const text = drawn(failed('Tests failed\nat line 3'));
      expect(text).toBe('✕ Bash · Run tests\n  ↳ Tests failed · ctrl+o details');
      expect(drawn(failed('Tests failed\nat line 3', { expanded: true }))).toBe('✕ Bash · Run tests\n  ↳ Tests failed\n    at line 3');
    });

    it('wraps at 44 columns with a hanging indent and puts the hint below when it does not fit', () => {
      const rows = drawn(failed('The command failed while it was reading the configuration of the project\nmore'), { width: 44 }).split('\n');
      expect(rows).toEqual(['✕ Bash · Run tests', '  ↳ The command failed while it was reading',
        '    the configuration of the project', '    ctrl+o details']);
    });

    it('is not told twice when the output already has it', () => {
      expect(drawn(failed('Exit 1', { output: 'boom\nExit 1', expanded: true })).match(/Exit 1/g)).toHaveLength(1);
    });
  });

  describe('a permission review', () => {
    it('shows why a call was denied without running terminal codes from the reason', () => {
      const frame = raw(call({ toolName: 'write', status: 'error', permissionDecision: {
        toolName: 'write', source: 'reviewer', verdict: 'deny', timestamp: 2,
        reason: 'Not authorized\n\u001b[2J', reviewerModel: 'tev1:4b',
      } }));
      expect(stripAnsi(frame)).toContain('Auto denied · tev1:4b · Not authorized \\x1b[2J');
      expect(frame).not.toContain('\u001b[2J');
    });

    it('leaves why the user was asked to the dialog and the details', () => {
      const asked = { toolName: 'write', source: 'reviewer', verdict: 'ask', reason: 'Protected target', timestamp: 2 } as const;
      expect(drawn(call({ status: 'awaiting_user', permissionDecision: asked }))).not.toContain('Protected target');
      expect(drawn(call({ status: 'denied', permissionDecision: asked }))).not.toContain('Protected target');
      expect(drawn(call({ expanded: true, permissionDecision: asked }))).toContain('↳ Auto requested approval · Protected target');
    });

    it.each(['allow', 'ask'] as const)('gives a command its summary after %s and nothing else', verdict => {
      const frame = drawn(call({
        toolName: 'bash', arguments: { command: 'grep -n foo src', description: 'Old description' }, collapsed: true,
        permissionDecision: { toolName: 'bash', source: 'reviewer', verdict, reason: 'Shell review', reviewerModel: 'tev1:4b', timestamp: 2,
          explanation: { text: 'Find references to foo in src.', mayMakeChanges: false } },
      }), { config: { show_tool_parameters_in_chat: true } });
      expect(frame).toBe('✓ Bash · Find references to foo in src.');
    });
  });

  describe('an edit', () => {
    const lines = (word: string) => Array.from({ length: 40 }, (_, index) => `${word} ${index}\n`).join('');
    const edit = (more: Partial<ToolCallTreeNode> = {}) => call({ toolName: 'write', output: undefined, arguments: { file_path: 'a.ts' },
      diffPreview: { oldContent: '', newContent: lines('added'), filePath: 'a.ts', operationType: 'write' }, ...more });

    it.each(['write', 'apply-patch'])('keeps %s on one row while applying it unless opened', toolName => {
      const running = edit({ toolName, status: 'executing', executionStartTime: Date.now() });
      expect(drawn(running).split('\n')).toEqual([expect.stringContaining('+40 −0')]);
      expect(drawn({ ...running, expanded: true })).toContain('added 39');
      expect(drawn(edit())).toBe('✓ Write · a.ts · +40 −0');
      expect(drawn(edit({ expanded: true }))).toContain('added 39');
    });

    it('previews the first changed region of a grouped edit', () => {
      const unchanged = lines('context');
      const change = edit({ expanded: true, diffPreview: { filePath: 'a.ts', operationType: 'write',
        oldContent: unchanged, newContent: 'first change\n' + unchanged + 'second change\n' } });
      const preview = stripAnsi(renderToString(<CallView call={change} width={80} preview/>, { columns: 80 }));
      expect(preview).toContain('first change');
      expect(preview).toContain('1 more region');
      expect(preview).not.toContain('second change');
      expect(drawn(change)).toContain('second change');
    });

    it('says what a check found that the edit is to blame for, and nothing about errors from before', () => {
      const checked = (file_check: object) => drawn(edit({ expanded: true, diffPreview: undefined,
        result: { success: true, error: '', file_check: file_check as never } }));
      const before = { passed: false, errors: [], pre_existing_errors: 59, message: 'This edit introduced no new errors.' };
      expect(checked(before)).toBe('✓ Write');
      expect(checked({ passed: true, errors: [] })).toBe('✓ Write');
      expect(checked({ ...before, errors: [{ line: 2, message: "Cannot find name 'x'" }, { line: 3, message: 'More' }] }))
        .toBe("✓ Write\n  ↳ ✕ File check failed: Cannot find name 'x'");
      const skipped = { passed: false, skipped: 'No tsconfig.json', errors: [] };
      expect(drawn(edit({ result: { success: true, error: '', file_check: skipped as never } }))).not.toContain('File check');
      expect(checked(skipped)).toBe('✓ Write\n  ↳ File check skipped: No tsconfig.json');
    });

    it('is copied without line numbers and gutters, and long lines in one piece', () => {
      const long = 'a line that has to be continued below itself because it is longer than the view';
      const frame = renderToString(<CopyMarksContext.Provider value={createCopyMarks()}>
        <CallView call={edit({ expanded: true, output: 'Checked\nTwice',
          diffPreview: { oldContent: 'old\n', newContent: `${long}\n`, filePath: 'a.ts', operationType: 'write' } })} width={60}/>
      </CopyMarksContext.Provider>, { columns: 60 });
      const text = parseRendered(frame);
      const copied = selectedText(text.rows.map((_, row) => ({ text, row, from: 0, to: 60 })));
      expect(copied.split('\n').slice(1)).toEqual(['1 addition · 1 deletion · a.ts', '- old', `+ ${long}`, 'Checked', 'Twice']);
    });
  });

  describe('an agent', () => {
    const agent = (more: Partial<ToolCallTreeNode> = {}) => call({
      toolName: 'agent', arguments: { description: 'Review persistence', task_prompt: 'Long instructions' }, output: 'Private report', toolUseCount: 4, ...more,
    });

    it.each(['agent', 'sessions'])('is told by %s without its report', toolName => {
      expect(drawn(agent({ toolName }))).toMatch(/^✓ \S.* · Review persistence$/);
      expect(drawn(agent({ toolName, expanded: true }))).not.toContain('Private report');
    });

    it('keeps its description when it is opened, and shows what it was asked', () => {
      const text = drawn(agent({ expanded: true }));
      expect(text).toContain('Agent · Review persistence');
      expect(text).toContain('↳ Long instructions');
      expect(text).toContain('↳ 4 tool uses');
    });

    it('still shows what waits for the user or went wrong below it', () => {
      const children = [
        { id: 'decision', toolName: 'write', arguments: {}, status: 'awaiting_user', startTime: 2 },
        { id: 'failure', toolName: 'read', arguments: {}, status: 'error', error: 'Missing file', startTime: 3 },
        { id: 'success', toolName: 'glob', arguments: {}, status: 'success', startTime: 4 },
      ] satisfies ToolCallTreeNode[];
      const text = drawn(agent({ status: 'executing', collapsed: true, children }));
      expect(text).toMatch(/Waiting for you · Write\n.*Read\n.*Missing file/);
      expect(text).not.toContain('Glob');
      expect(drawn(agent({ expanded: true, children }))).toContain('Glob');
    });

    it('shows directions and the answers to them in order', () => {
      expect(drawn(agent({
        interjections: [{ id: 'one', message: 'Keep the exported API stable.', timestamp: 2 }],
        acknowledgments: [{ id: 'ack', message: 'I will preserve the API.', timestamp: 3 }],
      })).split('\n').slice(1).map(line => line.trim())).toEqual(['> Keep the exported API stable.', 'I will preserve the API.']);
    });
  });

  it('shows the children of any other call while it is not collapsed', () => {
    const children = [call({ id: 'child', toolName: 'grep' })];
    expect(drawn(call({ toolName: 'wrapper', children }))).toContain('Grep');
    expect(drawn(call({ toolName: 'wrapper', children, collapsed: true }))).not.toContain('Grep');
    expect(drawn(call({ toolName: 'wrapper', children, collapsed: true }), { config: { show_full_tool_output: true } })).toContain('Grep');
  });

  it('shows arguments only to users who asked for them', () => {
    const state = call({ arguments: { description: 'Read config', limit: 20 } });
    expect(drawn(state)).not.toContain('limit');
    expect(drawn(state, { config: { show_tool_parameters_in_chat: true } })).toContain('↳ limit: 20');
  });
});

describe('clicking a call', () => {
  class Stdin extends EventEmitter {
    isTTY = true;
    setEncoding = (): this => this;
    setRawMode = (): this => this;
    ref = (): this => this;
    unref = (): this => this;
  }
  const mounted: { unmount: () => void }[] = [];
  afterEach(() => mounted.splice(0).forEach(instance => instance.unmount()));

  it('toggles it', async () => {
    const source = new Stdin();
    const written: string[] = [];
    const onToggle = vi.fn();
    const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 30, isTTY: true, write: () => true });
    mounted.push(render(
      <PointerProvider input={new TerminalInputStream(source as unknown as NodeJS.ReadStream)} tracking
        write={sequence => { written.push(sequence); }} terminalRows={() => 30}>
        <CallView call={call()} width={80} onToggle={onToggle}/>
      </PointerProvider>, { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }));
    await vi.waitFor(() => expect(written).toContain(MOUSE_TRACKING_ENABLE));

    // The row is the only one drawn. The cursor rests below it, on row 21.
    source.emit('data', '\x1b[<0;4;20M\x1b[<0;4;20m');
    await vi.waitFor(() => expect(written).toContain('\x1b[6n'));
    source.emit('data', '\x1b[21;1R');
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith('a'));
  });
});
