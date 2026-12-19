import React, { useState } from 'react';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { render } from 'ink';
import { describe, expect, test, vi } from 'vitest';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import { InputPrompt } from '../InputPrompt.js';
import { EMPTY_DRAFT } from '../../hooks/usePromptDraft.js';
import type { CompletionProvider } from '../../../services/CompletionProvider.js';
import type { CommandHistory } from '../../../services/CommandHistory.js';
import type { Agent } from '../../../agent/Agent.js';

class FakeStdout extends EventEmitter {
  public frames: string[] = [];
  public columns = 80;
  public rows = 24;
  write = (frame: string): boolean => {
    this.frames.push(frame);
    return true;
  };
}

class FakeStdin extends PassThrough {
  public isTTY = true;
  setRawMode = (): this => this;
  ref = (): this => this;
  unref = (): this => this;
}

const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('short windows keep the draft and selected suggestion together without a border', async () => {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  stdout.rows = 12;
  stdout.columns = 40;
  const completionProvider = { getCompletions: async () => ['first', 'second'].map(value =>
    ({ value, type: 'command', description: 'long description '.repeat(10) })) } as unknown as CompletionProvider;
  const instance = render(
    <TerminalContext.Provider value={deriveWidths(stdout.columns, stdout.rows)}>
      <InputPrompt prominent onSubmit={() => {}} completionProvider={completionProvider} />
    </TerminalContext.Provider>,
    { stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false }
  );
  try {
    const frame = () => stripAnsi(stdout.frames.findLast(value => value.trim()) ?? '');
    stdin.write('/foo');
    await vi.waitFor(() => expect(frame()).toContain('1/2 first'));
    stdin.write('\x1b[B');
    await vi.waitFor(() => expect(frame()).toContain('2/2 second'));
    expect(frame()).toContain('/foo');
    expect(frame()).not.toContain('╭');
    expect(frame().trimEnd().split('\n')).toHaveLength(3);
  } finally {
    instance.unmount();
  }
});

test('Escape cancels quit confirmation before another Ctrl+C', async () => {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const changed = vi.fn();
  const mounted = render(<InputPrompt onSubmit={vi.fn()} onExitConfirmationChange={changed} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await settle();
    stdin.write('\x03');
    await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(true));
    stdin.write('\x1b');
    await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(false));
    stdin.write('\x03');
    await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(true));
  } finally { mounted.unmount(); }
});

const ControlledPrompt: React.FC = () => {
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  return <InputPrompt onSubmit={() => {}} draft={draft} onDraftChange={setDraft} />;
};

describe('InputPrompt controlled buffer', () => {
  test('admits successive messages without waiting for history persistence', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const submitted: string[] = [];
    const history = {
      addCommand: vi.fn(),
      save: vi.fn(() => new Promise<void>(() => {})),
    } as unknown as CommandHistory;
    const instance = render(
      <InputPrompt
        commandHistory={history}
        onSubmit={value => {
          submitted.push(value);
        }}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );
    try {
      await settle();
      for (const message of ['first message', 'second message']) {
        stdin.write(message);
        await settle();
        stdin.write('\r');
        await settle();
      }
      expect(submitted).toEqual(['first message', 'second message']);
      expect(history.addCommand).toHaveBeenNthCalledWith(1, 'first message');
      expect(history.addCommand).toHaveBeenNthCalledWith(2, 'second message');
      expect(history.save).not.toHaveBeenCalled();
    } finally {
      instance.unmount();
    }
  });

  test('preserves pasted prose containing an existing path as literal input', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const submitted: string[] = [];
    const instance = render(
      <InputPrompt
        onSubmit={value => {
          submitted.push(value);
        }}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );
    const message = `Build the project in ${process.cwd()} and verify it.`;

    stdin.write(message);
    await settle();
    stdin.write('\r');
    await settle();

    expect(submitted).toEqual([message]);
    instance.unmount();
  });

  test('retains explicit @ paths as the eager attachment contract', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const onSubmit = vi.fn();
    const instance = render(<InputPrompt onSubmit={onSubmit} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const message = `Inspect @${process.cwd()}`;

    stdin.write(message);
    await settle();
    stdin.write('\r');
    await settle();

    expect(onSubmit).toHaveBeenCalledWith(message, { directories: [process.cwd()] });
    instance.unmount();
  });

  test('typing advances the local and preserved buffers without an update loop', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const instance = render(<ControlledPrompt />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    await settle();
    stdin.write('a');
    await settle();

    const frame = stdout.frames.map(stripAnsi).findLast(value => value.includes('a')) ?? '';
    expect(frame).toContain('> a');
    expect(consoleError.mock.calls.flat().join(' ')).not.toContain('Maximum update depth exceeded');

    instance.unmount();
    consoleError.mockRestore();
  });

  test('completion navigation owns vertical arrows without moving the cursor', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const calls: Array<{ input: string; cursor: number }> = [];
    const completionProvider = {
      getCompletions: vi.fn(async (input: string, cursor: number) => {
        calls.push({ input, cursor });
        return [
          { value: 'model', type: 'option' as const },
          { value: 'reasoning_effort', type: 'option' as const },
        ];
      }),
    } as unknown as CompletionProvider;
    const instance = render(<InputPrompt onSubmit={() => {}} completionProvider={completionProvider} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    stdin.write('/config set ');
    await new Promise(resolve => setTimeout(resolve, 200));
    calls.length = 0;
    stdin.write('\u001b[A');
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(calls.every(call => call.cursor === '/config set '.length)).toBe(true);
    instance.unmount();
  });

  test('enter submits when the selected suggestion is already fully typed', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const submitted: string[] = [];
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => {
        const match = input.match(/context_size=(\d*)$/);
        if (!match) return [];
        return ['32768']
          .filter(value => value.startsWith(match[1]))
          .map(value => ({
            value,
            type: 'option' as const,
            insertText: `context_size=${value}`,
          }));
      }),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt
        onSubmit={value => {
          submitted.push(value);
        }}
        completionProvider={completionProvider}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    stdin.write('/config set context_size=32768');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\r');
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(submitted).toEqual(['/config set context_size=32768']);
    instance.unmount();
  });

  test('keeps the suggestion surface mounted while refreshed results are pending', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => [
        {
          value: input === '/co' ? 'config' : 'clear',
          type: 'command' as const,
          insertText: input === '/co' ? '/config' : '/clear',
          replaceStart: 0,
          replaceEnd: input.length,
        },
      ]),
    } as unknown as CompletionProvider;
    const instance = render(<InputPrompt onSubmit={() => {}} completionProvider={completionProvider} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    stdin.write('/c');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('clear');

    stdin.write('o');
    await settle();

    const pendingFrame = stripAnsi(stdout.frames.at(-1) ?? '');
    expect(pendingFrame).toContain('clear');

    await new Promise(resolve => setTimeout(resolve, 200));
    const refreshedFrame = stripAnsi(stdout.frames.at(-1) ?? '');
    expect(refreshedFrame).toContain('config');
    instance.unmount();
  });

  test('refreshes a stale menu before accepting with Tab', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const onBufferChange = vi.fn();
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => [
        {
          value: input === '/co' ? 'config' : 'clear',
          type: 'command' as const,
          insertText: input === '/co' ? '/config' : '/clear',
          enterBehavior: 'submit' as const,
          replaceStart: 0,
          replaceEnd: input.length,
        },
      ]),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt
        onSubmit={() => {}}
        onDraftChange={draft => onBufferChange(draft.text)}
        completionProvider={completionProvider}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    stdin.write('/c');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('o');
    await settle();
    stdin.write('\t');
    await settle();

    expect(completionProvider.getCompletions).toHaveBeenLastCalledWith('/co', 3, false);
    expect(onBufferChange).toHaveBeenLastCalledWith('/config ');
    instance.unmount();
  });

  test('history mode keeps Down assigned to newer history even at cursor start', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const getPrevious = vi.fn(() => ({ command: '/config set ', index: 0 }));
    const getNext = vi.fn(() => null);
    const commandHistory = {
      getPrevious,
      getNext,
      addCommand: vi.fn(),
      save: vi.fn(async () => {}),
    } as unknown as CommandHistory;
    const completionProvider = {
      getCompletions: vi.fn(async () => [{ value: 'model', type: 'option' as const }]),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt onSubmit={() => {}} commandHistory={commandHistory} completionProvider={completionProvider} />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    await settle();
    stdin.write('\u001b[A');
    await settle();
    stdin.write('\u001b[B');
    await settle();

    expect(getPrevious).toHaveBeenCalledOnce();
    expect(getNext).toHaveBeenCalledWith(0);
    instance.unmount();
  });

  test('Tab accepts a suggestion without also inserting editor whitespace', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const onSubmit = vi.fn();
    const onBufferChange = vi.fn();
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => [
        {
          value: 'example',
          type: 'command' as const,
          insertText: '/example',
          enterBehavior: 'submit' as const,
          replaceStart: 0,
          replaceEnd: input.length,
        },
      ]),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt
        onSubmit={onSubmit}
        onDraftChange={draft => onBufferChange(draft.text)}
        completionProvider={completionProvider}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    stdin.write('/ex');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\t');
    await settle();

    expect(onBufferChange).toHaveBeenLastCalledWith('/example ');
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('> /example');
    expect(onSubmit).not.toHaveBeenCalled();
    instance.unmount();
  });

  test('Enter accepts an argument suggestion without submitting the command', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const onSubmit = vi.fn();
    const onBufferChange = vi.fn();
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => [
        {
          value: 'model',
          type: 'option' as const,
          insertText: 'model=',
          replaceStart: '/config set '.length,
          replaceEnd: input.length,
          continueInput: true,
        },
      ]),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt
        onSubmit={onSubmit}
        onDraftChange={draft => onBufferChange(draft.text)}
        completionProvider={completionProvider}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    stdin.write('/config set mo');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\r');
    await settle();

    expect(onBufferChange).toHaveBeenLastCalledWith('/config set model=');
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('> /config set model=');
    expect(onSubmit).not.toHaveBeenCalled();
    instance.unmount();
  });

  test('Enter runs a complete slash-command suggestion', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const onSubmit = vi.fn();
    const completionProvider = {
      getCompletions: vi.fn(async (input: string) => [
        {
          value: 'help',
          type: 'command' as const,
          insertText: '/help',
          enterBehavior: 'submit' as const,
          replaceStart: 0,
          replaceEnd: input.length,
        },
      ]),
    } as unknown as CompletionProvider;
    const instance = render(<InputPrompt onSubmit={onSubmit} completionProvider={completionProvider} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    stdin.write('/he');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\r');
    await settle();

    expect(onSubmit).toHaveBeenCalledWith('/help', undefined);
    instance.unmount();
  });

  test('ignores stale async completion results after the buffer changes', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    let resolveFirst: ((value: Array<{ value: string; type: 'command' }>) => void) | undefined;
    const completionProvider = {
      getCompletions: vi.fn((input: string) => {
        if (input === '/a') {
          return new Promise<Array<{ value: string; type: 'command' }>>(resolve => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve([]);
      }),
    } as unknown as CompletionProvider;
    const instance = render(<InputPrompt onSubmit={() => {}} completionProvider={completionProvider} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    stdin.write('/a');
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(resolveFirst).toBeDefined();
    stdin.write('b');
    await settle();
    resolveFirst?.([{ value: 'agent', type: 'command' }]);
    await settle();

    expect(stripAnsi(stdout.frames.at(-1) ?? '')).not.toContain('suggestion');
    instance.unmount();
  });

  test('history restores the draft even when the recalled command has completions', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const getPrevious = vi.fn(() => ({ command: '/config set ', index: 0 }));
    const getNext = vi.fn(() => null);
    const commandHistory = {
      getPrevious,
      getNext,
      addCommand: vi.fn(),
      save: vi.fn(async () => {}),
    } as unknown as CommandHistory;
    const completionProvider = {
      getCompletions: vi.fn(async () => [{ value: 'model', type: 'option' as const }]),
    } as unknown as CompletionProvider;
    const instance = render(
      <InputPrompt onSubmit={() => {}} commandHistory={commandHistory} completionProvider={completionProvider} />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      }
    );

    stdin.write('draft');
    await settle();
    stdin.write('\u001b[A');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\u001b[B');
    await settle();

    expect(getNext).toHaveBeenCalledWith(0);
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('> draft');
    instance.unmount();
  });

  test('Escape dismisses suggestions without interrupting on the same keypress', async () => {
    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const interrupt = vi.fn();
    const agent = {
      isProcessing: () => true,
      interrupt,
    } as unknown as Agent;
    const completionProvider = {
      getCompletions: vi.fn(async () => [{ value: 'config', type: 'command' as const }]),
    } as unknown as CompletionProvider;
    const instance = render(<InputPrompt onSubmit={() => {}} completionProvider={completionProvider} agent={agent} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    stdin.write('/co');
    await new Promise(resolve => setTimeout(resolve, 200));
    stdin.write('\u001b');
    await vi.waitFor(() => expect(stripAnsi(stdout.frames.at(-1) ?? '')).not.toContain('suggestion'));

    expect(interrupt).not.toHaveBeenCalled();
    instance.unmount();
  });
});

test('Alt+Enter queues while Enter steers, and Alt+Up recalls without submitting', async () => {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const onFollowUp = vi.fn();
  const onInterjection = vi.fn();
  const onSubmit = vi.fn();
  const recall = vi.fn(() => 'editable follow-up');
  const agent = { isProcessing: () => true } as Agent;
  const instance = render(
    <InputPrompt
      agent={agent}
      onSubmit={onSubmit}
      onFollowUp={onFollowUp}
      onInterjection={onInterjection}
      onRecallFollowUp={recall}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    }
  );
  try {
    await settle();
    stdin.write('later');
    await settle();
    stdin.write('\x1b\r');
    await settle();
    expect(onFollowUp).toHaveBeenCalledWith('later', undefined);
    expect(onInterjection).not.toHaveBeenCalled();
    stdin.write('now');
    await settle();
    stdin.write('\r');
    await settle();
    expect(onInterjection).toHaveBeenCalledWith('now');
    stdin.write('\x1b[1;3A');
    await settle();
    expect(recall).toHaveBeenCalledOnce();
    expect(stdout.frames.join('')).toContain('editable follow-up');
    expect(onSubmit).not.toHaveBeenCalled();
  } finally {
    instance.unmount();
  }
});

test('completed conversations cannot submit or interrupt a reused agent', async () => {
  const stdin = new FakeStdin();
  const interrupt = vi.fn();
  const onSubmit = vi.fn();
  const onExitAgent = vi.fn();
  const instance = render(
    <InputPrompt
      conversationReadOnly
      agent={{ isProcessing: () => true, interrupt } as unknown as Agent}
      onSubmit={onSubmit}
      onExitAgent={onExitAgent}
    />,
    {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    }
  );
  try {
    await settle();
    stdin.write('draft');
    await settle();
    stdin.write('\r');
    await settle();
    stdin.write('\x1b');
    // Ink buffers bare Escape for 20ms to distinguish split key sequences.
    await vi.waitFor(() => expect(onExitAgent).toHaveBeenCalledOnce());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    expect(onExitAgent).toHaveBeenCalledOnce();
  } finally {
    instance.unmount();
  }
});

test('a prominent prompt keeps the cursor visible in a long draft and submits the complete text', async () => {
  const stdout = new FakeStdout();
  stdout.rows = 12;
  const stdin = new FakeStdin();
  const onSubmit = vi.fn();
  const instance = render(<InputPrompt prominent onSubmit={onSubmit} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  try {
    await settle();
    const draft = Array.from({ length: 40 }, (_, i) => `Draft line ${i}`).join('\n');
    stdin.write(draft);
    await settle();
    const end = stripAnsi(stdout.frames.at(-1) ?? '');
    expect(end).toContain('Draft line 39');
    expect(end).not.toContain('Draft line 0');
    expect(end.split('\n').length).toBeLessThanOrEqual(5);
    stdin.write('\x1b[A');
    await settle();
    stdin.write('\x1b[A');
    await settle();
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('Draft line 37');
    stdin.write('\r');
    await settle();
    expect(onSubmit).toHaveBeenCalledWith(draft, undefined);
  } finally {
    instance.unmount();
  }
});

test('restores the cursor with the draft after a modal unmounts the editor', async () => {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  let draft = { text: 'abcd', cursor: 2 };
  const submitted = vi.fn();
  const prompt = () => (
    <InputPrompt
      draft={draft}
      onDraftChange={next => {
        draft = next;
      }}
      onSubmit={submitted}
    />
  );
  const instance = render(prompt(), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  try {
    await settle();
    stdin.write('X');
    await settle();
    expect(draft).toEqual({ text: 'abXcd', cursor: 3 });
    instance.rerender(<React.Fragment />);
    await settle();
    instance.rerender(prompt());
    await settle();
    stdin.write('Y');
    await settle();
    expect(draft).toEqual({ text: 'abXYcd', cursor: 4 });
    stdin.write('\r');
    await settle();
    expect(submitted).toHaveBeenCalledWith('abXYcd', undefined);
    expect(draft).toEqual({ text: '', cursor: 0 });
  } finally {
    instance.unmount();
  }
});

test('ignores Kitty key releases instead of inserting or submitting twice', async () => {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const submitted = vi.fn();
  let draft = EMPTY_DRAFT;
  const instance = render(
    <InputPrompt
      onSubmit={submitted}
      onDraftChange={next => {
        draft = next;
      }}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    }
  );
  try {
    await settle();
    stdin.write('\x1b[97;1:1u');
    await settle();
    stdin.write('\x1b[97;1:3u');
    await settle();
    expect(draft.text).toBe('a');
    stdin.write('\x1b[13;1:3u');
    await settle();
    expect(submitted).not.toHaveBeenCalled();
    stdin.write('\r');
    await settle();
    expect(submitted).toHaveBeenCalledExactlyOnceWith('a', undefined);
  } finally {
    instance.unmount();
  }
});

test('Ctrl+Enter submits through the detach-and-submit path while plain Enter remains normal', async () => {
  const stdout = new FakeStdout(); const stdin = new FakeStdin();
  const submit = vi.fn(); const background = vi.fn(); const backgroundCurrent = vi.fn();
  const instance=render(<InputPrompt onSubmit={submit} onBackgroundAndSubmit={background} onBackgroundCommand={backgroundCurrent}/>,{stdout:stdout as unknown as NodeJS.WriteStream,stdin:stdin as unknown as NodeJS.ReadStream,debug:true,exitOnCtrlC:false,patchConsole:false});
  try {
    await settle(); stdin.write('run build'); await settle(); stdin.write('\x1b[13;5u'); await settle();
    expect(background).toHaveBeenCalledWith('run build',undefined);
    expect(submit).not.toHaveBeenCalled();
    stdin.write('next prompt'); await settle(); stdin.write('\u0002'); await settle();
    expect(backgroundCurrent).toHaveBeenCalledOnce();
    expect(stripAnsi(stdout.frames.at(-1) ?? '')).toContain('next prompt');
    stdin.write('\r'); await settle(); expect(submit).toHaveBeenCalledWith('next prompt',undefined);
  } finally { instance.unmount(); }
});
