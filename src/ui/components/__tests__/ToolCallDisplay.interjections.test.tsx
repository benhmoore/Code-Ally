import React from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolCallDisplay } from '../ToolCallDisplay.js';
import type { ToolCallState } from '@shared/index.js';

class Stdout extends EventEmitter {
  columns = 100;
  rows = 30;
  frames: string[] = [];
  write = (frame: string) => { this.frames.push(frame); return true; };
}
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => mounted.splice(0).forEach(item => item.unmount()));

describe('nested tool direction rendering', () => {
  it.each(['agent', 'sessions'])('summarizes %s without rendering its report', async toolName => {
    const stdout = new Stdout();
    const call: ToolCallState = {
      id: 'task', toolName, arguments: { description: 'Review persistence', task_prompt: 'Long instructions' },
      status: 'success', startTime: 1, endTime: 15, output: 'Private report', toolUseCount: 4,
    };
    mounted.push(render(<ToolCallDisplay toolCall={call}/>, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false,
    }));
    await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Review persistence'));
    expect(stdout.frames.at(-1)).not.toMatch(/Private report|Long instructions|4 tool uses/);
  });

  it('keeps decisions and failures visible while a task is compact', async () => {
    const stdout = new Stdout();
    const call: ToolCallState = { id: 'task', toolName: 'agent', arguments: {}, status: 'executing', startTime: 1, collapsed: true };
    mounted.push(render(<ToolCallDisplay toolCall={{ ...call, children: [
      { id: 'decision', toolName: 'write', arguments: {}, status: 'awaiting_user', startTime: 2 },
      { id: 'failure', toolName: 'read', arguments: {}, status: 'error', error: 'Missing file', startTime: 3 },
      { id: 'success', toolName: 'glob', arguments: {}, status: 'success', startTime: 4 },
    ] }}/>, { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }));
    await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Write'));
    expect(stdout.frames.at(-1)).toContain('Missing file');
    expect(stdout.frames.at(-1)).not.toContain('Glob');
  });

  it('shows denied review reasons without executing embedded terminal controls', async () => {
    const stdout = new Stdout();
    const call: ToolCallState = {
      id: 'denied', toolName: 'write', arguments: {}, status: 'error', startTime: 1,
      permissionDecision: {
        toolName: 'write', source: 'reviewer', verdict: 'deny', timestamp: 2,
        reason: 'Not authorized\n\u001b[2J', reviewerModel: 'tev1:4b',
      },
    };
    mounted.push(render(<ToolCallDisplay toolCall={call}/>, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false,
    }));
    await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Auto denied · tev1:4b · Not authorized \\x1b[2J'));
    expect(stdout.frames.at(-1)).not.toContain('\u001b[2J');
  });

  it.each(['allow', 'ask'] as const)('shows the Bash summary after %s and remount, even when collapsed', async verdict => {
    const call: ToolCallState = {
      id: 'reviewed', toolName: 'bash', arguments: { command: 'grep -n foo src', description: 'Old description' },
      status: 'success', startTime: 1, endTime: 5, collapsed: true,
      permissionDecision: {
        toolName: 'bash', source: 'reviewer', verdict,
        explanation: { text: 'Find references to foo in src.', mayMakeChanges: false },
        reason: 'Shell review', reviewerModel: 'tev1:4b', timestamp: 2,
      },
    };
    for (let mount = 0; mount < 2; mount++) {
      const stdout = new Stdout();
      const instance = render(<ToolCallDisplay toolCall={call} config={{ show_tool_parameters_in_chat: true }}/>, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        debug: true, exitOnCtrlC: false, patchConsole: false,
      });
      mounted.push(instance);
      await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Find references to foo in src.'));
      expect(stdout.frames.at(-1)).not.toMatch(/Auto approved|grep -n|Old description/);
      instance.unmount();
    }
  });

  it('renders runtime-owned directions and acknowledgments identically after remount without event replay', async () => {
    const call: ToolCallState = { id: 'delegation', toolName: 'agent', arguments: {}, status: 'success', startTime: 1, endTime: 5,
      interjections: [{ id: 'direction', message: 'Keep the exported API stable.', timestamp: 2 }],
      acknowledgments: [{ id: 'ack', message: 'I will preserve the API.', timestamp: 3 }] };
    for (let mount = 0; mount < 2; mount++) {
      const stdout = new Stdout();
      // No ActivityProvider is required: the row is a pure projection of its props.
      const instance = render(<ToolCallDisplay toolCall={call}/>, { stdout: stdout as unknown as NodeJS.WriteStream,
        debug: true, exitOnCtrlC: false, patchConsole: false });
      mounted.push(instance);
      await vi.waitFor(() => expect(stdout.frames.at(-1)).toContain('Keep the exported API stable.'));
      expect(stdout.frames.at(-1)).toContain('I will preserve the API.');
      instance.unmount();
    }
  });
});
