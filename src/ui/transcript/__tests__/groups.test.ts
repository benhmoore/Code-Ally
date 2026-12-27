import { describe, expect, it } from 'vitest';
import type { Message, ToolCallTreeNode } from '@shared/index.js';
import {
  batchCells, describeGroup, findActiveBatch, findRecoveredFailures, fitTargets, groupCalls, isInBar, isRoutine, type CallItem,
} from '../groups.js';

/** The number in the ID is the time. */
function call(id: string, toolName: string, more: Partial<ToolCallTreeNode> = {}): ToolCallTreeNode {
  const startTime = Number(id.replace(/\D/g, '')) || 1;
  return { id, toolName, status: 'success', startTime, endTime: startTime + 5, arguments: {}, ...more };
}
const item = (node: ToolCallTreeNode): CallItem => ({ type: 'call', call: node, timestamp: node.startTime });
interface Text { type: 'message'; timestamp: number; from: string }
const message = (timestamp: number, from = 'assistant'): Text => ({ type: 'message', timestamp, from });

describe('isRoutine', () => {
  it('keeps approvals and user commands separate while work is in progress', () => {
    expect(isRoutine(call('a', 'bash', { status: 'awaiting_user' }))).toBe(false);
    expect(isRoutine(call('a', 'bash', { status: 'executing', approvedByUser: true }))).toBe(false);
    expect(isRoutine(call('a', 'bash', { status: 'pending', userCommand: true }))).toBe(false);
  });

  it('never folds a command of the user', () => {
    expect(isRoutine(call('a', 'read', { userCommand: true }))).toBe(false);
  });

  it('accepts successful lookups, commands and edits', () => {
    for (const name of ['read', 'grep', 'glob', 'ls', 'tree', 'bash', 'write', 'apply-patch', 'web-search', 'web-fetch', 'read-history']) {
      expect(isRoutine(call('a', name))).toBe(true);
    }
  });

  it('keeps meaningful permission reviews and joins calls that policy approved', () => {
    const permissionDecision = { toolName: 'read', source: 'policy', verdict: 'allow', reason: 'Workspace read', timestamp: 2 } as const;
    expect(isRoutine(call('a', 'read', { permissionDecision }))).toBe(true);
    expect(isRoutine(call('a', 'read', { permissionDecision: { ...permissionDecision, verdict: 'ask', reason: 'Protected target' } }))).toBe(false);
    expect(isRoutine(call('a', 'read', { permissionDecision: { ...permissionDecision, source: 'shadow' } }))).toBe(false);
  });

  it.each<[string, ToolCallTreeNode]>([
    ['an agent', call('a', 'agent')],
    ['a failure', call('a', 'read', { status: 'error' })],
    ['an error of a finished call', call('a', 'read', { error: 'failed' })],
    ['a hidden call', call('a', 'read', { visibleInChat: false })],
    ['a transparent wrapper', call('a', 'read', { isTransparent: true })],
    ['output that is always shown', call('a', 'read', { alwaysShowFullOutput: true })],
    ['a direction from the user', call('a', 'read', { interjections: [{ message: 'Stop', timestamp: 1 }] })],
    ['a change by a tool that is not an edit', call('a', 'read', {
      diffPreview: { oldContent: 'a', newContent: 'b', filePath: 'file.ts', operationType: 'replace' } })],
    ['a tool search that found nothing', call('a', 'tool-search', { output: 'No tools matched' })],
    ['a warning from a server', call('a', 'x', { mcp: { label: 'Server / Tool', summary: 'done', warning: 'Partial' } })],
  ])('gives %s its own row', (_, node) => {
    expect(isRoutine(node)).toBe(false);
  });

  it('depends on children that can be seen', () => {
    expect(isRoutine(call('a', 'read', { children: [call('b', 'read')] }))).toBe(false);
    expect(isRoutine(call('a', 'read', { children: [call('b', 'read', { visibleInChat: false })] }))).toBe(true);
  });

  it('does not depend on whether the call is open', () => {
    expect(isRoutine(call('a', 'read', { expanded: true }))).toBe(true);
  });
});

describe('describeGroup', () => {
  it('counts what was done and names what it was done to', () => {
    expect(describeGroup([
      call('grep-1', 'grep', { arguments: { pattern: 'ToolCall' } }),
      call('grep-2', 'grep', { arguments: { pattern: 'Conversation' } }),
      call('glob-3', 'glob', { arguments: { patterns: ['**/*.tsx'] }, result: { success: true, error: '', total_matches: 12 } }),
      call('ls-4', 'ls', { arguments: { path: 'src/ui' } }),
      call('tree-5', 'tree', { arguments: { paths: ['src/ui', 'src/tools'] } }),
      call('read-6', 'read', { arguments: { file_path: 'src/ui/View.tsx' }, result: { success: true, error: '', files_read: 3, total_lines: 42 } }),
    ])).toMatchObject({
      id: 'grep-1',
      text: 'Searched for 2 patterns, looked for files (12 found), listed 1 directory, inspected 2 trees, read 3 files (42 lines)',
      targets: ['ToolCall', 'Conversation', '**/*.tsx', 'ui', 'tools', 'View.tsx'],
    });
  });

  it('says what a search for files found, not what it was asked', () => {
    const glob = (id: string, total_matches?: number) => call(id, 'glob', {
      arguments: { patterns: ['**/*.ts'] }, result: { success: true, error: '', ...(total_matches !== undefined && { total_matches }) },
    });
    expect(describeGroup([glob('a-1', 0), glob('b-2', 0)]).text).toBe('Looked for files (no matches)');
    expect(describeGroup([glob('a-1', 0), glob('b-2', 3)]).text).toBe('Looked for files (3 found)');
    // One of them still runs.
    expect(describeGroup([glob('a-1'), glob('b-2', 3)]).text).toBe('Looked for files');
  });

  it('counts files from the arguments when the result has no number', () => {
    expect(describeGroup([call('a', 'read', { arguments: { file_path: ['a.ts', 'b.ts'] } })]).text).toBe('Read 2 files');
  });

  it('names edited files and hosts, each once', () => {
    expect(describeGroup([
      call('a', 'write', { arguments: { file_path: '/x/a.ts' } }), call('b', 'write', { arguments: { file_path: '/x/a.ts' } }),
      call('c', 'web-fetch', { arguments: { url: 'https://example.com/docs' } }), call('d', 'web-fetch', { arguments: { url: 'not a url' } }),
    ])).toMatchObject({ text: 'Made 2 edits, fetched 2 web pages', targets: ['a.ts', 'example.com'] });
  });

  it('sets failures apart in the text', () => {
    const { text, failures } = describeGroup([call('a', 'bash'), call('b', 'bash', { status: 'error', error_type: 'command_failed' })]);
    expect(text).toBe('Ran 2 commands (1 failed)');
    expect(failures).toBe('(1 failed)');
  });

  it('takes no terminal codes from arguments', () => {
    expect(describeGroup([call('a', 'grep', { arguments: { pattern: '\x1b[2Jx\ny' } })]).targets).toEqual(['x y']);
  });
});

describe('fitTargets', () => {
  const files = ['app.ts', 'view.ts', 'store.ts', 'types.ts', 'index.ts'];
  it.each([
    [60, 'app.ts, view.ts, store.ts +2'],
    [28, 'app.ts, view.ts, store.ts +2'],
    [27, 'app.ts, view.ts +3'],
    [12, 'app.ts +4'],
    [8, 'app.… +4'],
    [5, ''],
  ])('fits %i cells', (width, text) => {
    expect(fitTargets(files, width)).toBe(text);
  });

  it('names all of a few and nothing of none', () => {
    expect(fitTargets(files.slice(0, 3), 60)).toBe('app.ts, view.ts, store.ts');
    expect(fitTargets([], 60)).toBe('');
  });
});

describe('groupCalls', () => {
  it('joins routine calls until something else is said or fails', () => {
    const command = item(call('cmd-1', 'bash'));
    const failed = item(call('read-4', 'read', { status: 'error' }));
    const checked = (id: string, file_check: object) => item(call(id, 'apply-patch', { result: { success: true, error: '', file_check: file_check as never } }));
    const checkFailed = checked('edit-5', { passed: false });
    const checkSkipped = checked('edit-6', { passed: false, skipped: 'Invalid tsconfig' });
    expect(groupCalls([
      command, item(call('write-2', 'write')), item(call('read-3', 'read')),
      message(4), command, failed, checkSkipped, checkFailed, command, command,
    ])).toMatchObject([
      { type: 'group', group: { text: 'Ran 1 command, made 1 edit, read 1 file' } },
      message(4), command, failed,
      { type: 'group', group: { text: 'Ran 2 commands, made 2 edits' } },
    ]);
  });

  it('joins calls of servers with other calls and keeps warnings visible', () => {
    const mcp = (id: string, label: string, warning?: string) => item(call(id, label, { mcp: { label, summary: 'done', warning } }));
    const warned = mcp('mcp-5', 'Studio / Set Material', 'Partial');
    expect(groupCalls([
      item(call('search-1', 'tool-search', { output: 'Loaded 10 tools' })),
      mcp('mcp-2', 'Studio / Begin Task'), mcp('mcp-3', 'Studio / Create Collection'), mcp('mcp-4', 'Tracker / Search'), warned,
      mcp('mcp-6', 'Studio / Search Catalog'), mcp('mcp-7', 'Studio / Search Catalog'), message(8), mcp('mcp-9', 'Studio / Finish Task'),
    ])).toMatchObject([
      { type: 'group', group: { text: 'Loaded 10 tools, made 2 Studio calls, made 1 Tracker call' } },
      warned,
      { type: 'group', group: { text: 'Studio / Search Catalog · 2 calls' } },
      message(8),
      { type: 'call', call: { id: 'mcp-9' } },
    ]);
  });
});

describe('findRecoveredFailures', () => {
  const failure = (id: string, more: Partial<ToolCallTreeNode> = {}) => item(call(id, 'bash', {
    status: 'error', error: 'Exit code 1', error_type: 'command_failed', result: { success: false, error: 'Exit code 1' }, ...more,
  }));
  const recovered = (items: (CallItem | Text)[], turnRunning = false) =>
    [...findRecoveredFailures<Text>(items, other => other.from === 'user', turnRunning)];
  const next = item(call('read-40', 'read'));

  it('finds commands after which the agent went on', () => {
    expect(recovered([failure('cmd-10'), message(20), next])).toEqual(['cmd-10']);
  });

  it('leaves the last failure of a turn alone', () => {
    expect(recovered([failure('cmd-10')])).toEqual([]);
    expect(recovered([failure('cmd-10'), item(call('bash-20', 'bash', { status: 'executing' }))])).toEqual([]);
    expect(recovered([failure('cmd-10'), message(20), message(30, 'user'), next])).toEqual([]);
  });

  it('leaves every failure of the running turn alone, and only those', () => {
    expect(recovered([failure('cmd-10'), next], true)).toEqual([]);
    expect(recovered([failure('cmd-10'), item(call('cmd-20', 'bash')), message(30, 'user'), failure('cmd-32'), next], true)).toEqual(['cmd-10']);
  });

  it('does not take a call that ran beside the failure for a recovery, nor other kinds of error', () => {
    expect(recovered([failure('cmd-10', { endTime: 50 }), next])).toEqual([]);
    expect(recovered([failure('cmd-10', { error_type: 'validation_error' }), next])).toEqual([]);
  });
});

describe('a running batch', () => {
  const calls = [call('a-1', 'bash'), call('b-2', 'bash', { status: 'executing' }), call('c-3', 'bash', { status: 'pending' })];
  const asking = (ids: string[]): Message[] => [{ role: 'assistant', content: '',
    tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'bash', arguments: {} } })) }];

  it('lasts until all of its calls have ended', () => {
    const messages = asking(['a-1', 'b-2', 'c-3']);
    expect(findActiveBatch(messages, calls)).toMatchObject({ id: 'batch-a-1', calls: [{ id: 'a-1' }, { id: 'b-2' }, { id: 'c-3' }] });
    expect(findActiveBatch(messages, calls.map(node => ({ ...node, status: 'success' as const })))).toBeUndefined();
  });

  it('is not shown when every running call has a row of its own', () => {
    const messages = asking(['a-1', 'b-2']);
    expect(findActiveBatch(messages, [calls[0]!, { ...calls[1]!, alwaysShowFullOutput: true }])).toBeUndefined();
  });

  it('leaves out agents, open calls and calls that wait for the user', () => {
    const messages = asking(['a-1', 'b-2', 'c-3']);
    expect(findActiveBatch(messages, [calls[0]!, { ...calls[1]!, expanded: true }, calls[2]!])?.calls.map(node => node.id)).toEqual(['a-1', 'c-3']);
    expect(findActiveBatch(messages, [{ ...calls[0]!, toolName: 'agent' }, { ...calls[1]!, status: 'awaiting_user' }, calls[2]!])).toBeUndefined();
  });

  it('does not take back the row of a call the user approved, nor those of its finished siblings', () => {
    const messages = asking(['a-1', 'b-2', 'c-3']);
    const approved = { ...calls[1]!, approvedByUser: true };
    expect(findActiveBatch(messages, [calls[0]!, approved, { ...calls[2]!, status: 'success' }])).toBeUndefined();
    expect(findActiveBatch(messages, [calls[0]!, approved, calls[2]!])?.calls.map(node => node.id)).toEqual(['a-1', 'c-3']);
  });

  it('gives calls with something to show a row beside it', () => {
    expect(calls.map(node => isInBar(node))).toEqual([true, true, true]);
    expect(isInBar({ ...calls[0]!, status: 'error' })).toBe(false);
    const edit = { ...calls[1]!, toolName: 'apply-patch',
      diffPreview: { filePath: 'a.ts', operationType: 'apply-patch', oldContent: 'a', newContent: 'b' } };
    expect(findActiveBatch(asking(['a-1', 'b-2']), [calls[0]!, edit])).toBeDefined();
    expect(isInBar(edit)).toBe(true);
  });

  it('fills the bar with finished calls, then running ones', () => {
    expect(batchCells([calls[2]!, calls[1]!, calls[0]!], 80).map(node => node.id)).toEqual(
      ['a-1', 'a-1', 'a-1', 'b-2', 'b-2', 'b-2', 'c-3', 'c-3', 'c-3']);
    expect(batchCells(Array.from({ length: 100 }, (_, index) => call(`x-${index + 1}`, 'bash')), 30)).toHaveLength(10);
  });
});
