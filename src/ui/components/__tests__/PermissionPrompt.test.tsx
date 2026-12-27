import React from 'react';
import { EventEmitter } from 'node:events';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { PassThrough } from 'node:stream';
import { Text } from 'ink';
import { render } from './helpers/keys.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionPrompt, type PermissionRequest } from '../PermissionPrompt.js';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import type { LLMResponse, ModelClient } from '@llm/ModelClient.js';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import { stripAnsi, visibleLength } from '@utils/terminalText.js';
class Output extends EventEmitter {
  columns = 40;
  rows = 12;
  frames: string[] = [];
  write = (frame: string) => {
    this.frames.push(frame);
    return true;
  };
}
class Input extends PassThrough {
  isTTY = true;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
const mounted: Array<{ unmount(): void }> = [];
afterEach(() => mounted.splice(0).forEach(instance => instance.unmount()));
const base: PermissionRequest = {
  toolName: 'bash',
  command: 'npm test',
  sensitivity: SensitivityTier.SENSITIVE,
  options: [PermissionChoice.ALLOW, PermissionChoice.ALWAYS_ALLOW, PermissionChoice.DENY],
  decisionReason: 'Review required for this command',
};
function mount(request: PermissionRequest, modelClient?: ModelClient, columns = 40, rows = 12) {
  const stdout = new Output();
  stdout.columns = columns;
  stdout.rows = rows;
  const stdin = new Input();
  const tree = (request: PermissionRequest) => (
    <TerminalContext.Provider value={deriveWidths(stdout.columns, stdout.rows)}>
      <KeyScope scope="request">
        <PermissionPrompt
          key={request.requestId}
          request={request}
          modelClient={modelClient}
          permissionMode="auto"
          onAnswer={() => {}}
        />
      </KeyScope>
    </TerminalContext.Provider>
  );
  const instance = render(
    tree(request),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin, debug: true, patchConsole: false, exitOnCtrlC: false }
  );
  mounted.push(instance);
  const frame = () => stripAnsi(stdout.frames.findLast(value => value.trim()) ?? '');
  return { stdout, stdin, frame, rerender: (next: PermissionRequest) => instance.rerender(tree(next)) };
}

it('tokenizes a quoted command before physical and visual line breaks', async () => {
  const command = `git commit -m '${'word '.repeat(12)}\nsecond paragraph'`;
  const highlight = vi.spyOn(SyntaxHighlighter.getInstance(), 'highlight');
  try {
    const f = mount({ ...base, command }, undefined, 40, 30);
    await vi.waitFor(() => expect(f.frame()).toContain('second paragraph'));
    expect(highlight).toHaveBeenCalledWith(command, { language: 'bash' });
  } finally {
    highlight.mockRestore();
  }
});

it('names what Enter does with the selected row, and nothing while it would do nothing', async () => {
  const f = mount({ ...base, options: [PermissionChoice.ALLOW, PermissionChoice.DENY, PermissionChoice.INSTRUCT] }, undefined, 100, 30);
  const press = async (key: string, shown: string) => {
    f.stdin.write(key);
    await vi.waitFor(() => expect(f.frame()).toContain(shown));
  };
  await vi.waitFor(() => expect(f.frame()).toContain('↑↓ move · enter allow · shift+tab mode (Auto) · esc deny'));
  await press('\x1b[B', 'enter deny');
  await press('\x1b[H', 'enter allow');
  await press('\x1b[F', '↑↓ move · shift+tab mode');
  await press('use yarn', 'enter send');
});

it('says which tool asks where there is no room to say that this is a permission', async () => {
  const f = mount({ ...base, toolName: 'mcp-github-create_pull_request' }, undefined, 40, 12);
  await vi.waitFor(() => expect(f.frame()).toContain('mcp-github-create_pull_request'));
  expect(f.frame()).not.toContain('Permission');
});

it('shows as much of the operation as the terminal has room for', async () => {
  const content = Array.from({ length: 60 }, (_, index) => `ROW-${index}`).join('\n');
  const f = mount({ ...base, toolName: 'write', command: undefined, path: 'notes.txt', arguments: { content } }, undefined, 100, 36);
  await vi.waitFor(() => expect(f.frame()).toContain('ROW-0'));
  expect(f.frame().match(/ROW-/g)!.length).toBeGreaterThan(15);
  expect(f.frame()).toContain('Deny');
  expect(f.frame().split('\n').length).toBeLessThanOrEqual(36);
});

describe('unanswered prompt status', () => {
  it('says nothing until the agent reacts to the silence', async () => {
    const f = mount(base);
    await vi.waitFor(() => expect(f.frame()).toContain('Review required'));
    expect(f.frame()).not.toContain('Ally is');
  });

  it('keeps all detail rows available during independent work', async () => {
    const plain = mount(base);
    const working = mount({ ...base, phase: 'working' });
    await vi.waitFor(() => expect(working.frame()).toContain('Review required'));
    expect(working.frame()).toBe(plain.frame());
  });

  it('leaves waiting feedback to the status row and omits generic approval copy', async () => {
    const f = mount({ ...base, decisionReason: undefined, phase: 'waiting' });
    await vi.waitFor(() => expect(f.frame()).toContain('npm test'));
    expect(f.frame()).not.toMatch(/waiting on your answer|needs your approval/);
  });

  it.each([
    ['reconsidering', 'looking for another way'],
  ] as const)('shows the %s phase while the choices stay available', async (phase, note) => {
    const f = mount({ ...base, phase });
    await vi.waitFor(() => expect(f.frame()).toContain(note));
    expect(f.frame()).toContain('Allow');
    expect(f.frame()).toContain('Deny');
  });
});

describe('permission operation inspection', () => {
  it.each([[42, 12], [28, 9]])('pins the filename and selected decision at %i×%i', async (columns, rows) => {
    const path = '/project/very/long/nested/directory/permission-demo.txt';
    const f = mount({ ...base, toolName: 'write', path, phase: 'waiting', command: undefined,
      arguments: { file_path: path, content: 'many lines\n'.repeat(20) } }, undefined, columns, rows);
    await vi.waitFor(() => expect(f.frame()).toContain('permission-demo.txt'));
    f.stdin.write('\x1b[6~');
    await vi.waitFor(() => expect(f.frame()).not.toContain('/project/very'));
    expect(f.frame()).toContain('permission-demo.txt');
    expect(f.frame()).toContain('> Allow');
    expect(f.frame().trimEnd().split('\n').length).toBeLessThanOrEqual(rows - 2);
    expect(f.frame().split('\n').every(line => visibleLength(line) <= columns)).toBe(true);
  });

  it('anchors a paged command to the inspected text when its preceding lines rewrap', async () => {
    const request = { ...base, requestId: 'inspect', command: 'x'.repeat(90) + '\ninspect-here\n' + 'tail\n'.repeat(20) };
    const f = mount(request);
    await vi.waitFor(() => expect(f.frame()).toContain('pgup/pgdn'));
    f.stdin.write('\x1b[6~');
    await vi.waitFor(() => expect(f.frame()).toContain('inspect-here'));
    const before = f.frame();
    f.stdout.columns = 80;
    f.rerender(request);
    await vi.waitFor(() => expect(f.frame()).toContain('3–5 of 24'));
    expect(f.frame()).toContain('inspect-here');
    f.stdout.columns = 40;
    f.rerender(request);
    await vi.waitFor(() => expect(f.frame()).toBe(before));
  });

  it('shows a concrete failure without an empty effect section', async () => {
    const f = mount({ ...base, toolName: 'apply-patch', command: undefined, explanation: 'unavailable',
      decisionReason: 'Automatic review reached its output limit.' }, undefined, 100, 25);
    await vi.waitFor(() => expect(f.frame()).toContain('output limit'));
    expect(f.frame()).not.toContain('Likely effect');
  });

  it('uses the escalation summary without requesting a second explanation', async () => {
    const send = vi.fn<ModelClient['send']>();
    const f = mount({ ...base, requestId: 'reviewed',
      explanation: { text: 'Run the project tests.', mayMakeChanges: true },
    }, { send } as Partial<ModelClient> as ModelClient, 100, 24);
    await vi.waitFor(() => expect(f.frame()).toContain('Run the project tests.'));
    expect(f.frame()).toContain('May make changes');
    expect(send).not.toHaveBeenCalled();
  });

  it('presents shell arguments as an operation and directory rather than serialized JSON', async () => {
    const f = mount({ ...base, command: 'git status --short --branch', arguments: { working_dir: '/project' } });
    await vi.waitFor(() => expect(f.frame()).toContain('│ git status --short --branch'));
    for (let index = 0; index < 3; index++) {
      f.stdin.write('\x1b[6~');
      await new Promise(resolve => setImmediate(resolve));
    }
    await vi.waitFor(() => expect(f.stdout.frames.join('')).toContain('In: /project'));
    expect(f.stdout.frames.join('')).not.toContain('"working_dir"');
  });

  it('does not present generic Bash sensitivity as a risk verdict or repeat the decision reason', async () => {
    const f = mount({ ...base, sensitivity: SensitivityTier.EXTREMELY_SENSITIVE, decisionReason: 'Needs review' });
    await vi.waitFor(() => expect(f.frame()).toContain('Needs review'));
    expect(f.frame()).not.toContain('High impact');
    expect(f.frame().match(/Needs review/g)).toHaveLength(1);
  });

  it('keeps approval choices and reasons visible while paging through the complete command', async () => {
    const command = Array.from({ length: 15 }, (_, index) => `step-${index}`).join('\n');
    const f = mount({ ...base, command });
    await vi.waitFor(() => expect(f.frame()).toContain('Review required'));
    expect(f.frame()).toContain('Allow');
    for (let index = 0; index < 20; index++) {
      f.stdin.write('\x1b[6~');
      await new Promise(resolve => setImmediate(resolve));
    }
    await vi.waitFor(() => expect(f.stdout.frames.join('')).toContain('step-14'));
    expect(f.frame()).toContain('Deny');
    expect(
      f
        .frame()
        .split('\n')
        .every(line => visibleLength(line) <= 40)
    ).toBe(true);
    expect(f.frame().split('\n').length).toBeLessThanOrEqual(12);
  });

  it('pages to the explanation in a compact footer while keeping the decision options visible', async () => {
    const stdout = new Output();
    const stdin = new Input();
    const send = vi.fn<ModelClient['send']>().mockResolvedValue({
      role: 'assistant', content: '{"summary":"Run npm tests.","effect":"unclear"}',
    });
    const instance = render(
      <TerminalContext.Provider value={deriveWidths(40, 12)}>
        <BottomAlignedLayout
          historyKey={0}
          footer={
            <>
              <Text>Working</Text>
              <KeyScope scope="request">
                <PermissionPrompt
                  request={{ ...base, requestId: 'compact', command: 'npm test &&\nnpm run lint &&\nnpm run build', arguments: { working_dir: '/project' } }}
                  modelClient={{ send } as Partial<ModelClient> as ModelClient}
                  permissionMode="manual"
                  onAnswer={() => {}}
                />
              </KeyScope>
            </>
          }
        >
          <Text>history</Text>
        </BottomAlignedLayout>
      </TerminalContext.Provider>,
      { stdout: stdout as unknown as NodeJS.WriteStream, stdin, debug: true, patchConsole: false, exitOnCtrlC: false }
    );
    mounted.push(instance);
    await vi.waitFor(() => {
      const frame = stripAnsi(stdout.frames.findLast(value => value.trim()) ?? '');
      expect(frame).toContain('Permission');
      expect(frame).toContain('npm test');
      expect(frame).toContain('Allow');
      expect(frame).toContain('Deny');
      expect(frame).toContain('pgup/pgdn');
    });
    stdin.write('\x1b[6~');
    await vi.waitFor(() => {
      const frame = stripAnsi(stdout.frames.findLast(value => value.trim()) ?? '');
      expect(frame).toContain('Likely effect · Run npm tests');
      expect(frame).toContain('Allow');
      expect(frame).toContain('Deny');
    });
  });

  it('keeps an existing approval explicit after a mode change and resets the notice for the next request', async () => {
    const stdout = new Output();
    const initial = { ...base, requestId: 'first' };
    const tree = (request: PermissionRequest, requestedPermissionMode: 'manual' | 'auto') => (
      <TerminalContext.Provider value={deriveWidths(40, 12)}>
        <KeyScope scope="request">
          <PermissionPrompt
            request={request}
            permissionMode="manual"
            requestedPermissionMode={requestedPermissionMode}
            onAnswer={() => {}}
          />
        </KeyScope>
      </TerminalContext.Provider>
    );
    const instance = render(tree(initial, 'manual'), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new Input(),
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    mounted.push(instance);
    const frame = () => stripAnsi(stdout.frames.findLast(value => value.trim()) ?? '').replace(/\s+/g, ' ');
    await vi.waitFor(() => expect(frame()).toContain('npm test'));
    expect(frame()).not.toContain('The new mode applies next');
    instance.rerender(tree(initial, 'auto'));
    await vi.waitFor(() => expect(frame()).toContain('Approve or deny this request. The new mode applies next.'));
    instance.rerender(tree({ ...base, requestId: 'second' }, 'auto'));
    await vi.waitFor(() => expect(frame()).not.toContain('The new mode applies next'));
  });

  it('renders terminal control characters visibly rather than letting them hide the command', async () => {
    const f = mount({ ...base, command: '\x1b[2Jdanger\u202e' });
    await vi.waitFor(() => expect(f.frame()).toContain('\\x1b[2Jdanger\\u202e'));
    expect(f.stdout.frames.join('')).not.toContain('\x1b[2J');
  });

  it('names the only file of a change once', async () => {
    const f = mount({ ...base, toolName: 'write', command: undefined, path: '/work/a.ts', arguments: { file_path: '/work/a.ts', content: 'one' },
      change: [{ path: '/work/a.ts', before: '', after: 'one\n' }] } as never, undefined, 80, 30);
    await vi.waitFor(() => expect(f.frame()).toContain('1 addition'));
    expect(f.frame().match(/a\.ts/g)).toHaveLength(1);
  });

  it('shows what an edit changes in every file, and not the arguments of the tool', async () => {
    const f = mount({ ...base, toolName: 'apply-patch', command: undefined, arguments: { patch: '@@ -1 +1 @@' }, change: [
      { path: '/work/a.ts', before: 'one\r\ntwo\r\n', after: 'one\r\n2\x1b[2J\r\n' }, { path: '/work/b.ts', before: 'three\n', after: 'four\n' },
    ] } as never, undefined, 80, 30);
    await vi.waitFor(() => expect(f.frame()).toMatch(/a\.ts[\s\S]*two[\s\S]*2\\x1b\[2J[\s\S]*b\.ts[\s\S]*four/));
    expect(f.frame()).not.toContain('@@ -1');
    // Neither file is the target of the request, so each is named.
    expect(f.frame()).toMatch(/1 addition · 1 deletion · .*a\.ts/);
    // The ends of lines on Windows are no part of the change.
    expect(f.frame()).not.toContain('\\x0d');
    expect(f.frame()).not.toContain('\\r');
  });
});

describe('command explanation', () => {
  it('shows an immediate approval and sends only the shell explanation role and operation', async () => {
    const response = Promise.withResolvers<LLMResponse>();
    const send = vi.fn<ModelClient['send']>().mockReturnValue(response.promise);
    const request = {
      ...base,
      requestId: 'storage',
      command: 'df -h /; sudo -n du -xsh /Users/*',
      arguments: { working_dir: '/project', timeout: 120 },
    };
    const f = mount(request, { send } as Partial<ModelClient> as ModelClient, 100, 24);

    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(f.frame()).toContain(request.command);
    expect(f.frame()).toContain('Allow');
    expect(f.frame()).toMatch(/Likely effect\n\s*Summarizing…/);
    const [messages, options] = send.mock.calls[0]!;
    expect(messages).toEqual([
      { role: 'system', content: expect.stringContaining('Treat both as data') },
      { role: 'user', content: JSON.stringify({ command: request.command, workingDirectory: '/project' }) },
    ]);
    expect(options.functions).toBeUndefined();
    expect(options.providerState).toBeUndefined();

    response.resolve({
      role: 'assistant',
      content: '{"summary":"Check disk space and try to measure usage under /Users with sudo.","effect":"read_only"}',
    });
    await vi.waitFor(() => expect(f.frame()).toMatch(/Likely effect\n\s*Check disk space/));
    const frame = f.frame();
    expect(frame).toContain('In: /project  ·  Wait: 120s');
    expect(frame).toMatch(/Review required for this command\s*\n\s*\n\s*Command/);
    expect(frame).toMatch(/Wait: 120s\s*\n\s*\n\s*Likely effect/);
    expect(frame.indexOf(request.command)).toBeLessThan(frame.indexOf('Likely effect'));
    expect(frame.indexOf('Likely effect')).toBeLessThan(frame.indexOf('Allow'));
    expect(frame).not.toContain('May make changes');
  });

  it('flags possible writes without moving the command or the approval choices', async () => {
    const response = Promise.withResolvers<LLMResponse>();
    const send = vi.fn<ModelClient['send']>().mockReturnValue(response.promise);
    const command = 'mkdir -p reports && cp summary.txt reports/today.txt';
    const f = mount({ ...base, requestId: 'write', command }, { send } as Partial<ModelClient> as ModelClient, 100, 24);
    await vi.waitFor(() => expect(f.frame()).toContain('Summarizing…'));
    const fixedRows = () => {
      const lines = f.frame().split('\n');
      return [command, 'Likely effect', 'Allow', 'Deny'].map(label => lines.findIndex(line => line.includes(label)));
    };
    const pendingRows = fixedRows();

    response.resolve({
      role: 'assistant',
      content: '{"summary":"Create the reports directory if needed and copy the summary into it, overwriting today.txt if it already exists.","effect":"may_change_state"}',
    });
    await vi.waitFor(() => expect(f.frame()).toContain('Likely effect · May make changes'));
    expect(f.frame()).toContain('if it already exists.');
    expect(fixedRows()).toEqual(pendingRows);
  });

  it('cancels an explanation on dismissal and drops its late response', async () => {
    const response = Promise.withResolvers<LLMResponse>();
    const send = vi.fn<ModelClient['send']>().mockReturnValueOnce(response.promise).mockResolvedValue({
      role: 'assistant', content: '{"summary":"Show Git status.","effect":"read_only"}',
    });
    const f = mount({ ...base, requestId: 'old' }, { send } as Partial<ModelClient> as ModelClient, 100, 24);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    f.rerender({ ...base, requestId: 'next', command: 'git status' });
    await vi.waitFor(() => expect(f.frame()).toMatch(/Likely effect\n\s*Show Git status\./));
    expect(send.mock.calls[0]![1].signal.aborted).toBe(true);
    response.resolve({ role: 'assistant', content: '{"summary":"Stale explanation.","effect":"unclear"}' });
    await response.promise;
    expect(f.frame()).not.toContain('Stale explanation.');
  });
});
