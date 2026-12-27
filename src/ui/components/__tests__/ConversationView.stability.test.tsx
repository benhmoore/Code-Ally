import React from 'react';
import { EventEmitter } from 'events';
import { Box } from 'ink';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Message, ToolCallState } from '@shared/index.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { deferredResultContent } from '@agent/deferredResults.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { ConversationView } from '../ConversationView.js';
import { MessageDisplay } from '../MessageDisplay.js';

class FakeStdout extends EventEmitter {
  public readonly frames: string[] = [];
  public columns = 80;
  public rows = 8;
  public isTTY = true;

  write = (frame: string): boolean => {
    // Terminal modes are not frames.
    if (frame !== '\x1b[?2004h') this.frames.push(frame);
    return true;
  };
}

const mounted: Array<{ unmount: () => void }> = [];
const waitForInk = () => new Promise(resolve => setTimeout(resolve, 80));

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
});

describe('ConversationView terminal stability', () => {
  test('groups successful MCP calls and retains warnings and expandable output', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 40;
    const calls: ToolCallState[] = [];
    const add = (label: string, summary: string, warning?: string) => {
      calls.push({ id: String(calls.length), startTime: calls.length + 1, toolName: label, arguments: {},
        status: 'success', mcp: { label, summary, warning },
        output: JSON.stringify({ payload: 'x'.repeat(240), tail: 'raw-detail' }) });
    };
    add('Example / Search', '1 result');
    add('Example / Search', '0 results');
    add('Other / Search', '2 results', 'Partial response');
    add('Other / Search', '4 results');
    add('Example / Update', '2 modified');
    add('Example / Render', '1 image');
    const view = (expandTools: boolean) => <ConversationView messages={[]} activeToolCalls={calls}
      transcriptViewKey={0} isThinking expandTools={expandTools}/>;
    const instance = render(view(false), { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => stdout.frames.at(-1) ?? '';
    await vi.waitFor(() => expect(frame()).toContain('Example / Search · 2 calls'));
    expect(frame()).toContain('Partial response');
    expect(frame()).toContain('Made 1 Other call, made 2 Example calls');
    expect(frame()).not.toContain('payload');
    instance.rerender(view(true));
    await vi.waitFor(() => expect(frame()).toContain('raw-detail'));
    expect(frame()).not.toContain('2 calls');
  });

  test.each([['bash', 'Bash', 'Ran 3 commands'], ['apply-patch', 'Apply Patch', 'Ran 2 commands, made 1 edit']])(
    'keeps a new %s inside the existing fold in every frame', async (toolName, label, finished) => {
      const stdout = new FakeStdout();
      stdout.rows = 32;
      const view = (status?: ToolCallState['status'], age = 6000) => <ConversationView messages={[]} isThinking transcriptViewKey={0}
        activeToolCalls={[
          { id: 'a', toolName: 'bash', arguments: {}, status: 'success', startTime: 0 },
          { id: 'b', toolName: 'bash', arguments: {}, status: 'success', startTime: 1 },
          ...status ? [{
            id: 'c', toolName, status, startTime: 2, arguments: { description: 'standalone detail' },
            ...(status === 'executing' && { executionStartTime: Date.now() - age }),
            ...(toolName === 'apply-patch' && status === 'executing' && {
              diffPreview: { filePath: 'test.ts', operationType: 'apply-patch', oldContent: 'before', newContent: 'after' },
            }),
          }] : [],
        ]}/>;
      const instance = render(view(), { stdout: stdout as unknown as NodeJS.WriteStream,
        debug: true, exitOnCtrlC: false, patchConsole: false });
      mounted.push(instance);
      const clean = (frame = '') => frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      await vi.waitFor(() => expect(clean(stdout.frames.at(-1))).toContain('✓ Ran 2 commands'));
      instance.rerender(view('executing', 3000));
      await waitForInk();
      expect(clean(stdout.frames.at(-1))).not.toContain(label);
      for (const status of ['pending', 'validating', 'scheduled', 'executing'] as const) {
        instance.rerender(view(status));
        await waitForInk();
        const row = clean(stdout.frames.at(-1)).split('\n').find(line => line.includes(label));
        expect(row).toContain('Ran 2 commands');
        expect(row).not.toContain('✓');
        if (status === 'executing') expect(row).toContain('6s');
      }
      instance.rerender(view('success'));
      await vi.waitFor(() => expect(clean(stdout.frames.at(-1))).toContain('✓ ' + finished));
      for (const frame of stdout.frames) {
        const lines = clean(frame).split('\n');
        expect(lines.filter(line => line.includes(label)).every(line => line.includes('Ran 2 commands'))).toBe(true);
      }
    },
  );

  test('groups commands without showing model-only shell warnings', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 32;
    mounted.push(render(<ConversationView messages={[]} activeToolCalls={[
      { id: 'a', toolName: 'bash', arguments: {}, status: 'success', startTime: 0 },
      { id: 'b', toolName: 'bash', arguments: {}, status: 'success', startTime: 1,
        result: { success: true, error: '', warning: 'Earlier step returned nonzero' } },
      { id: 'c', toolName: 'bash', arguments: {}, status: 'success', startTime: 3 },
    ]} transcriptViewKey={0} isThinking/>, { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false }));
    await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Ran 3 commands'));
    expect(stdout.frames.at(-1)).not.toMatch(/Earlier step returned nonzero|⚠/);
  });

  test('folds a failed command with its neighbour and restores its error when expanded', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 32;
    const failed: ToolCallState = { id: 'a', toolName: 'bash', arguments: {}, status: 'error', startTime: 2, endTime: 3,
      error: 'Command exited with code 1', error_type: 'command_failed' };
    const next: ToolCallState = { id: 'b', toolName: 'bash', arguments: {}, status: 'success', startTime: 6, endTime: 7 };
    const messages: Message[] = [
      { role: 'user', content: 'Go', timestamp: 1 },
      { role: 'assistant', content: '', thinking: 'hidden', timestamp: 4, thinkingStartTime: 4, thinkingEndTime: 5 },
    ];
    const view = (calls: ToolCallState[], expandTools = false) => <ConversationView messages={messages}
      activeToolCalls={calls} transcriptViewKey={0} expandTools={expandTools}/>;
    const instance = render(view([failed]), { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => stdout.frames.at(-1) ?? '';
    await vi.waitFor(() => expect(frame()).toContain('Command exited with code 1'));
    instance.rerender(view([failed, next]));
    await vi.waitFor(() => expect(frame()).toContain('Ran 2 commands (1 failed)'));
    expect(frame()).not.toContain('Command exited with code 1');
    instance.rerender(view([failed, next], true));
    await vi.waitFor(() => expect(frame()).toContain('Command exited with code 1'));
  });

  test('keeps a mixed batch of commands, web searches and reads on one row', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 32;
    const names = ['bash', 'bash', 'web-search', 'web-search', 'web-search', 'read', 'read', 'read'];
    const messages: Message[] = [{ role: 'assistant', content: 'Checking.', timestamp: 2,
      tool_calls: names.map((name, index) => ({ id: `${index}`, type: 'function', function: { name, arguments: {} } })) }];
    const view = (finished: number) => <ConversationView messages={messages} transcriptViewKey={0} isThinking
      activeToolCalls={names.map((toolName, index) => ({
        id: `${index}`, toolName, arguments: { description: `Step ${index}` }, startTime: 3 + index,
        status: index < finished ? 'success' : index === finished ? 'executing' : 'pending',
        ...(index === finished && { executionStartTime: Date.now() - 31_000 }),
      }))}/>;
    const instance = render(view(0), {
      stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => (stdout.frames.at(-1) ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    await vi.waitFor(() => expect(frame()).toMatch(/0\/8 · 3\ds {2}Bash · Step 0/));
    expect(frame().match(/Step/g)).toHaveLength(1);
    instance.rerender(view(4));
    await vi.waitFor(() => expect(frame()).toMatch(/4\/8 .*Step 4/));
    expect(frame().match(/Step/g)).toHaveLength(1);
    instance.rerender(view(8));
    await vi.waitFor(() => expect(frame()).toContain('✓ Ran 2 commands, made 3 web searches, read 3 files'));
  });

  test('shows a queued batch as one progress row that becomes its summary', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 32;
    const ids = ['a', 'b', 'c', 'd'];
    const messages: Message[] = [
      { role: 'user', content: 'Go', timestamp: 1 },
      { role: 'assistant', content: 'Checking.', timestamp: 2,
        tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'bash', arguments: {} } })) },
    ];
    const view = (statuses: ToolCallState['status'][], expandTools = false, commandFailed = false) => <ConversationView messages={messages}
      transcriptViewKey={0} isThinking expandTools={expandTools} activeToolCalls={ids.map((id, index) => ({
        id, toolName: 'bash', arguments: { description: `Step ${id}` }, status: statuses[index]!, startTime: 3 + index,
        ...(statuses[index] === 'error' && { error: 'Unexpected failure', error_type: commandFailed ? 'command_failed' as const : undefined }),
      }))}/>;
    const instance = render(view(['executing', 'pending', 'pending', 'pending']), {
      stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => (stdout.frames.at(-1) ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    await vi.waitFor(() => expect(frame()).toMatch(/^\s*─{12} 0\/4 {2}Bash · Step a/m));
    expect(frame().match(/Bash/g)).toHaveLength(1);

    instance.rerender(view(['success', 'success', 'executing', 'pending']));
    await vi.waitFor(() => expect(frame()).toMatch(/^\s*━{6}─{6} 2\/4 {2}Bash · Step c/m), { timeout: 3000 });
    expect(frame()).not.toContain('Ran 2 commands');

    instance.rerender(view(['success', 'error', 'executing', 'pending'], false, true));
    await vi.waitFor(() => expect(frame()).toContain('2/4 (1 failed)'));
    expect(frame()).not.toContain('Unexpected failure');

    // Other errors still need their own row.
    instance.rerender(view(['success', 'error', 'executing', 'pending']));
    await vi.waitFor(() => expect(frame()).toContain('Unexpected failure'));
    expect(frame()).toContain('2/4');

    instance.rerender(view(['success', 'success', 'executing', 'pending'], true));
    await vi.waitFor(() => expect(frame().match(/Bash/g)).toHaveLength(4));
    expect(frame()).not.toContain('2/4');

    instance.rerender(view(['success', 'success', 'success', 'success']));
    await vi.waitFor(() => expect(frame()).toContain('✓ Ran 4 commands'));
    expect(frame()).not.toMatch(/[━─]|4\/4/);
  });

  test('keeps the same blank row before a running command when it finishes', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 32;
    const view = (status: 'executing' | 'error') => <ConversationView
      messages={[{ role: 'assistant', content: 'Checking.', timestamp: 1 }]}
      activeToolCalls={[
        { id: 'a', toolName: 'bash', arguments: {}, status: 'error', error: 'first failure', startTime: 2 },
        { id: 'b', toolName: 'bash', arguments: {}, status, startTime: 3,
          error: status === 'error' ? 'second failure' : undefined },
      ]} transcriptViewKey={0} isThinking/>;
    const instance = render(view('executing'), { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => stdout.frames.at(-1) ?? '';
    await vi.waitFor(() => expect(frame()).toMatch(/first failure\n[ ]*\n[^\n]*Bash/));
    instance.rerender(view('error'));
    await vi.waitFor(() => expect(frame()).toContain('second failure'));
    expect(frame()).toMatch(/first failure\n[ ]*\n[^\n]*Bash/);
  });

  test('keeps completed work compact during the turn and opens details without exposing model messages', async () => {
    const stdout = new FakeStdout();
    stdout.rows = 44;
    const messages: Message[] = [
      { role: 'assistant', content: '', thinking: 'first', timestamp: 1, thinkingStartTime: 1, thinkingEndTime: 2001 },
      { role: 'assistant', content: '', thinking: 'repeat', timestamp: 2, thinkingStartTime: 1, thinkingEndTime: 2001 },
      { role: 'assistant', content: '', thinking: 'untimed', timestamp: 3 },
      { role: 'assistant', content: 'Checking files.', thinking: 'next', timestamp: 4, thinkingStartTime: 8001, thinkingEndTime: 9001 },
      { role: 'user', content: deferredResultContent('write', 'edit', 'internal'),
        metadata: { backgroundTaskResult: true, tool_status: { edit: 'success' } }, timestamp: 5 },
    ];
    const calls: ToolCallState[] = [
      { id: 'edit', toolName: 'apply-patch', status: 'success', startTime: 3.5, arguments: {},
        diffPreview: { oldContent: 'before\n', newContent: 'after\n', filePath: 'app.ts', operationType: 'apply-patch' },
        result: { success: true, error: '', file_check: { passed: false, errors: [{ message: 'Missing import' }] } } },
      { id: 'rejected', toolName: 'apply-patch', status: 'error', startTime: 6, arguments: {},
        error: 'Edit targets unread lines 6-6.', error_type: 'validation_error' },
      { id: 'cmd', toolName: 'bash', status: 'success', startTime: 5, arguments: { description: 'Run verification' },
        output: 'raw stdout ' + 'x'.repeat(400) + '\nlast output line' },
      { id: 'history', toolName: 'read-history', status: 'success', startTime: 5, arguments: {}, output: 'internal receipt' },
      { id: 'checkpoint', toolName: 'read-checkpoint', status: 'success', startTime: 5, arguments: {}, output: 'internal snapshot' },
      { id: 'search', toolName: 'tool-search', status: 'success', startTime: 7, arguments: {},
        output: 'Loaded 2 tools: custom-first, custom-second. They are callable now.' },
    ];
    const view = (expandTools: boolean) => <ConversationView messages={messages} activeToolCalls={calls}
      transcriptViewKey={0} isThinking expandTools={expandTools}/>;
    const instance = render(view(false), { stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    const frame = () => stdout.frames.at(-1) ?? '';
    await vi.waitFor(() => expect(frame()).toContain('loaded 2 tools'));
    expect(frame().match(/Thought for 3s/g)).toHaveLength(1);
    expect(frame()).toContain('Checking files.');
    expect(frame()).toContain('Ran 1 command, read 1 history page, read 1 checkpoint page');
    expect(frame()).toContain('app.ts');
    expect(frame()).toContain('+1');
    expect(frame()).toContain('−1');
    expect(frame()).not.toMatch(/File check|Missing import|unread lines/);
    expect(frame()).not.toContain('Run verification');
    expect(frame()).not.toMatch(/raw stdout|custom-first|before|after|internal|deferred-tool/);
    instance.rerender(view(true));
    await vi.waitFor(() => expect(frame()).toContain('custom-first'));
    expect(frame()).toContain('last output line');
    expect(frame()).toContain('before');
    expect(frame()).toContain('Missing import');
    expect(frame()).toContain('unread lines');
    expect(frame()).not.toMatch(/internal|deferred-tool/);
    instance.rerender(view(false));
    await vi.waitFor(() => expect(frame()).toContain('loaded 2 tools'));
    expect(frame()).not.toMatch(/raw stdout|last output line|custom-first|before|unread lines/);
    expect(calls[0]?.expanded).toBeUndefined();
    expect(messages[3]?.thinkingStartTime).toBe(8001);
  });

  test.each(['pending', 'executing'] as const)('three %s parallel agents retain headers before and after the first completion', async status => {
    const stdout = new FakeStdout();
    stdout.rows = 30;
    const calls: ToolCallState[] = [true, false, true].map((read_only, index) => ({
      id: `agent-${index}`,
      toolName: 'agent',
      arguments: { read_only, task_prompt: ('Inspect the workspace carefully. '.repeat(12) + '\n').repeat(5) },
      status,
      startTime: Date.now() - 6000,
    }));
    const view = (activeToolCalls: ToolCallState[]) => (
      <ConversationView
        messages={[]}
        activeToolCalls={activeToolCalls}
        statusMessages={[]}
        transcriptViewKey={0}
        isThinking
        config={{ show_thinking_in_chat: false }}
      />
    );
    const instance = render(view(calls), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await waitForInk();
    const initial = stdout.frames.at(-1) ?? '';
    expect(initial.match(/Read-only agent/g)).toHaveLength(2);
    expect(initial.match(/agent/gi)).toHaveLength(3);
    instance.rerender(
      view(
        calls.map((call, index) =>
          index === 0 ? { ...call, status: 'success', endTime: Date.now(), output: 'Done' } : call
        )
      )
    );
    await waitForInk();
    const settled = stdout.frames.at(-1) ?? '';
    expect(settled.match(/Read-only agent/g)).toHaveLength(2);
    expect(settled.match(/agent/gi)).toHaveLength(3);
  });

  test.each(['user', 'assistant'] as const)(
    'committed %s messages retain full width beside a narrow live region',
    async role => {
      const stdout = new FakeStdout();
      stdout.columns = 120;
      stdout.rows = 24;
      const content = 'Review storage, restart, and concurrent identifiers without modifying any project files.';
      const instance = render(
        <Box flexDirection="column" width={120} padding={1}>
          <Box width={118}>
            <ConversationView
              messages={[{ id: 'review-request', role, content }]}
              activeToolCalls={[]}
              statusMessages={[]}
              transcriptViewKey={0}
              streamingContent="working"
              config={{ show_thinking_in_chat: false }}
            />
          </Box>
        </Box>,
        { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }
      );
      mounted.push(instance);
      await waitForInk();
      expect(stdout.frames.join('')).toContain(content);
    }
  );

  test('streaming updates do not clear and repaint committed scrollback', async () => {
    const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `completed line ${index}`,
      timestamp: index + 1,
    }));
    const stdout = new FakeStdout();
    const baseProps = {
      messages,
      activeToolCalls: [],
      compactionNotices: [],
      statusMessages: [],
      transcriptViewKey: 0,
      config: { show_thinking_in_chat: false },
    };
    const instance = render(<ConversationView {...baseProps} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: false,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await waitForInk();

    const frameCount = stdout.frames.length;
    instance.rerender(<ConversationView {...baseProps} streamingContent="working" />);
    await waitForInk();

    const updateOutput = stdout.frames.slice(frameCount).join('');
    expect(updateOutput).not.toContain('\x1B[2J\x1B[3J\x1B[H');
    expect(updateOutput).not.toContain('completed line 0');
  });

  test('completed tool output retains the conversation width in the viewport', async () => {
    const stdout = new FakeStdout();
    stdout.columns = 120;
    stdout.rows = 24;
    const toolCall: ToolCallState = {
      id: 'wide-output',
      status: 'success',
      toolName: 'bash',
      arguments: { command: 'inspect' },
      output: 'abcdefghijklmnopqrstuvwxyz 0123456789 this output should remain on one physical line',
      startTime: 1,
      endTime: 2,
    };
    const instance = render(
      <ActivityProvider activityStream={new ActivityStream()}>
        <ConversationView
          messages={[]}
          activeToolCalls={[toolCall]}
          expandTools
          statusMessages={[]}
          transcriptViewKey={0}
          config={{ show_thinking_in_chat: false }}
        />
      </ActivityProvider>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );
    mounted.push(instance);
    await waitForInk();

    const output = stdout.frames.join('');
    expect(output).toContain('abcdefghijklmnopqrstuvwxyz 0123456789 this output should remain on one physical line');
  });
});

describe('MessageDisplay thinking visibility', () => {
  const message: Message = {
    id: 'thinking-message',
    role: 'assistant',
    content: 'Final answer',
    thinking: 'private reasoning content',
    thinkingStartTime: 1,
    thinkingEndTime: 1001,
  };

  test('shows only a collapsed thinking indicator when the setting is false', () => {
    const stdout = new FakeStdout();
    const instance = render(<MessageDisplay message={message} config={{ show_thinking_in_chat: false }} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    const output = stdout.frames.join('');
    expect(output).toContain('Final answer');
    expect(output).not.toContain('private reasoning content');
    expect(output).toContain('∴ Thought for 1s');
  });

  test('shows thinking when explicitly enabled', () => {
    const stdout = new FakeStdout();
    const instance = render(<MessageDisplay message={message} config={{ show_thinking_in_chat: true }} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    expect(stdout.frames.join('')).toContain('private reasoning content');
  });
});
