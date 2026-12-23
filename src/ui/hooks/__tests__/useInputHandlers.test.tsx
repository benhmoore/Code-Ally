import React, { useEffect } from 'react';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSION_MESSAGES } from '@config/constants.js';
import { ActivityEventType } from '@shared/index.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { AppActions } from '../../contexts/AppContext.js';
import { attachDroppedImages, clearImageAttachments } from '@services/ImageAttachments.js';
import { useInputHandlers, type CommandTerminal } from '../useInputHandlers.js';

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 30;
  isTTY = true;
  write = (): boolean => true;
}

const mounted: Array<{ unmount: () => void }> = [];
const terminal = { open: vi.fn(), insert: vi.fn(), resume: vi.fn(async () => {}) } satisfies CommandTerminal;

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  vi.clearAllMocks();
  const registry = ServiceRegistry.getInstance() as any;
  registry._services.clear();
  registry._descriptors.clear();
});

describe('useInputHandlers interjection routing', () => {
  it('routes to the selected main agent even while an injectable delegate is active', async () => {
    const addUserInterjection = vi.fn();
    const interrupt = vi.fn();
    const injectUserMessage = vi.fn();
    const registry = ServiceRegistry.getInstance();
    const mainAgent = { getSession: () => ({ submit: async (text: string) => { addUserInterjection(text); interrupt({ kind: 'user_interjection' }); return { kind: 'steered' }; } }) } as any;
    registry.registerInstance('agent', mainAgent);
    registry.registerInstance('tool_manager', {
      getActiveInjectableTool: () => ({
        name: 'agent',
        callId: 'child-call',
        tool: { injectUserMessage },
      }),
    } as any);

    const activityStream = new ActivityStream();
    const emitted: any[] = [];
    activityStream.subscribe('*', (event) => emitted.push(event));
    let completion: Promise<void> | undefined;

    const Harness = () => {
      const { handleInterjection } = useInputHandlers(
        null,
        { id: 'main', kind: 'primary', agent: mainAgent, activityStream, isAvailable: () => true },
        { addMessage: vi.fn() } as unknown as AppActions,
        terminal,
      );
      useEffect(() => {
        completion = handleInterjection('keep this with main');
      }, [handleInterjection]);
      return null;
    };

    const instance = render(<Harness />, {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await completion;

    expect(addUserInterjection).toHaveBeenCalledWith('keep this with main');
    expect(interrupt).toHaveBeenCalledWith({ kind: 'user_interjection' });
    expect(injectUserMessage).not.toHaveBeenCalled();
    expect(emitted.at(-1)).toMatchObject({
      type: 'user_interjection',
      parentId: 'root',
      data: { targetAgent: 'main' },
    });
  });

  it('keeps child interjections out of the primary UI projection', async () => {
    const addUserInterjection = vi.fn();
    const interrupt = vi.fn();
    const childStream = new ActivityStream('child-call');
    const childAgent = { getSession: () => ({ submit: async (text: string) => { addUserInterjection(text); interrupt({ kind: 'user_interjection' }); return { kind: 'steered' }; } }) } as any;
    const addMessage = vi.fn();
    let completion: Promise<void> | undefined;

    const Harness = () => {
      const { handleInterjection } = useInputHandlers(
        null,
        { id: 'child-call', kind: 'child', agent: childAgent, activityStream: childStream, isAvailable: () => true },
        { addMessage } as unknown as AppActions,
        terminal,
      );
      useEffect(() => { completion = handleInterjection('change the child task'); }, [handleInterjection]);
      return null;
    };

    const instance = render(<Harness />, {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await completion;

    expect(addUserInterjection).toHaveBeenCalledWith('change the child task');
    expect(interrupt).toHaveBeenCalledWith({ kind: 'user_interjection' });
    expect(addMessage).not.toHaveBeenCalled();
  });

  it('reports a child-completion race instead of dropping or misrouting input', async () => {
    const addUserInterjection = vi.fn();
    const addMessage = vi.fn();
    let completion: Promise<void> | undefined;

    const Harness = () => {
      const { handleInterjection } = useInputHandlers(
        null,
        {
          id: 'finished-child',
          kind: 'child',
          agent: { addUserInterjection, interrupt: vi.fn() } as any,
          activityStream: new ActivityStream('finished-child'),
          isAvailable: () => false,
        },
        { addMessage } as unknown as AppActions,
        terminal,
      );
      useEffect(() => { completion = handleInterjection('late follow-up'); }, [handleInterjection]);
      return null;
    };

    const instance = render(<Harness />, {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await completion;

    expect(addUserInterjection).not.toHaveBeenCalled();
    expect(addMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('already finished'),
      metadata: { isError: true },
    }));
  });
});

describe('command background and prompt submission', () => {
  it('detaches only selected conversation commands before normal session admission', async () => {
    const order: string[] = [];
    const backgroundForeground = vi.fn((owner: string) => {order.push(owner); return 1;});
    const submit = vi.fn(async (text: string) => {order.push(text); return {kind:'completed'};});
    const childAgent = {getInstanceId:()=> 'selected-child-owner', getSession:()=>({submit})} as any;
    ServiceRegistry.getInstance().registerInstance('bash_process_manager',{backgroundForeground} as any);
    let handlers!: ReturnType<typeof useInputHandlers>;
    function Harness() {
      handlers=useInputHandlers(null,{id:'child',kind:'child',agent:childAgent,activityStream:new ActivityStream('child'),isAvailable:()=>true},{addMessage:vi.fn()} as any,terminal);
      return null;
    }
    mounted.push(render(<Harness/>,{stdout:new FakeStdout() as unknown as NodeJS.WriteStream,debug:true,exitOnCtrlC:false,patchConsole:false}));
    await vi.waitFor(()=>expect(handlers).toBeDefined());
    await handlers.handleBackgroundAndSubmit('next instruction');
    expect(order).toEqual(['selected-child-owner','next instruction']);
    expect(submit).toHaveBeenCalledWith('next instruction',expect.objectContaining({mode:'follow_up',execute:expect.any(Function)}));
  });
});


it('executes credential assignments unchanged while redacting the submitted command echo', async () => {
  const input = '/config set api_key=UX-FAKE-CANARY=tail';
  const agent = { getInstanceId: () => 'main', getMessages: () => [] } as any;
  const stream = new ActivityStream(); const addMessage = vi.fn();
  const handleCommand = vi.fn(async () => ({ kind: 'report' as const, markdown: `Saved securely: ${input}` }));
  let completion: Promise<void> | undefined;
  const actions = { addMessage } as unknown as AppActions;
  function Harness() {
    const { handleInput } = useInputHandlers({ handleCommand } as any,
      { id: 'main', kind: 'primary', agent, activityStream: stream, isAvailable: () => true }, actions, terminal);
    useEffect(() => { completion = handleInput(input); }, [handleInput]);
    return null;
  }
  mounted.push(render(<Harness />, { stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
    debug: true, exitOnCtrlC: false, patchConsole: false }));
  await new Promise(resolve => setTimeout(resolve, 0)); await completion;
  expect(handleCommand).toHaveBeenCalledWith(input, [], expect.anything());
  expect(addMessage).toHaveBeenCalledWith({ role: 'user', content: '/config set api_key=[REDACTED]' });
  expect(JSON.stringify(addMessage.mock.calls)).not.toContain('UX-FAKE-CANARY');
});

describe('what a command did', () => {
  async function run(result: unknown) {
    const agent = { getInstanceId: () => 'main', getMessages: () => [] } as any;
    const stream = new ActivityStream();
    const statuses: unknown[] = [];
    stream.subscribe(ActivityEventType.STATUS_MESSAGE, event => statuses.push(event.data));
    const addMessage = vi.fn();
    const handleCommand = vi.fn(async () => { if (result instanceof Error) throw result; return result; });
    let handlers!: ReturnType<typeof useInputHandlers>;
    function Harness() {
      handlers = useInputHandlers({ handleCommand } as any,
        { id: 'main', kind: 'primary', agent, activityStream: stream, isAvailable: () => true },
        { addMessage } as unknown as AppActions, terminal);
      return null;
    }
    mounted.push(render(<Harness />, { stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true, exitOnCtrlC: false, patchConsole: false }));
    await vi.waitFor(() => expect(handlers).toBeDefined());
    await handlers.handleInput('/command');
    return { statuses, conversation: addMessage.mock.calls.map(([{ role, content, metadata }]) => [role, content, metadata]) };
  }

  it('stays out of the conversation when there is nothing to read', async () => {
    expect(await run({ kind: 'none' })).toEqual({ statuses: [], conversation: [] });
    expect(await run({ kind: 'notice', text: 'Directory added' }))
      .toEqual({ statuses: [{ message: 'Directory added', transient: true }], conversation: [] });
  });

  it('is shown under the command when it is an answer or an error', async () => {
    expect((await run({ kind: 'report', markdown: '**Usage**' })).conversation).toEqual([
      ['user', '/command', undefined], ['assistant', '**Usage**', { isCommandResponse: true }],
    ]);
    const failed = [['user', '/command', undefined], ['assistant', 'No such prompt', { isError: true }]];
    expect((await run({ kind: 'error', message: 'No such prompt' })).conversation).toEqual(failed);
    expect((await run(new Error('No such prompt'))).conversation).toEqual(failed);
  });

  it('goes to the terminal when it opens, asks, inserts or resumes', async () => {
    const question = { question: 'Clear?', effect: '', verb: 'Clear' }, act = vi.fn();
    const shown = [
      await run({ kind: 'open', surface: { kind: 'todos' } }),
      await run({ kind: 'confirm', question, act }),
      await run({ kind: 'insert', text: 'Write the notes' }),
      await run({ kind: 'resume', sessionId: 'b' }),
    ];
    expect(terminal.open.mock.calls).toEqual([[{ kind: 'todos' }], [{ kind: 'confirm', confirmation: { ...question, run: expect.any(Function) } }]]);
    expect(terminal.insert).toHaveBeenCalledWith('Write the notes');
    expect(terminal.resume).toHaveBeenCalledWith('b');
    expect(shown.flatMap(({ conversation }) => conversation)).toEqual([]);
    expect(act).not.toHaveBeenCalled();
    terminal.resume.mockRejectedValueOnce(new Error('The session file is damaged'));
    expect((await run({ kind: 'resume', sessionId: 'b' })).conversation.at(-1)?.[1]).toBe('The session file is damaged');
  });
});

it('checks for interrupted edits since the last submission, ignoring synthetic turns', async () => {
  const getPatchesSinceTimestamp = vi.fn(async () => []);
  ServiceRegistry.getInstance().registerInstance('patch_manager', { getPatchesSinceTimestamp } as any);
  const agent = {
    getInstanceId: () => 'main',
    getSession: () => ({ submit: (text: string, options: { execute: (text: string) => Promise<void> }) => options.execute(text) }),
    getMessages: () => [
      { role: 'user', content: 'Edit', timestamp: 10 },
      { role: 'user', content: 'Evidence', timestamp: 20, metadata: { visionObservation: true } },
    ],
    getTurnSnapshot: () => ({ terminationReason: 'interrupted' }),
    sendMessage: async () => PERMISSION_MESSAGES.USER_FACING_INTERRUPTION,
    getTokenManager: () => ({ updateTokenCount: vi.fn(), getContextUsagePercentage: () => 0 }),
    getContextMessages: () => [],
  } as any;
  let handlers!: ReturnType<typeof useInputHandlers>;
  function Harness() {
    handlers = useInputHandlers(null,
      { id: 'main', kind: 'primary', agent, activityStream: new ActivityStream(), isAvailable: () => true },
      { addMessage: vi.fn(), setContextUsage: vi.fn() } as unknown as AppActions, terminal);
    return null;
  }
  mounted.push(render(<Harness />, { stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
    debug: true, exitOnCtrlC: false, patchConsole: false }));
  await vi.waitFor(() => expect(handlers).toBeDefined());
  await handlers.handleInput('Edit');
  expect(getPatchesSinceTimestamp).toHaveBeenCalledWith(10);
});

describe('image attachments', () => {
  it('sends the attached image with its message and queues it instead of steering', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'send-image-'));
    try {
      const file = path.join(directory, 'a.png');
      await sharp({ create: { width: 9, height: 4, channels: 3, background: 'red' } }).png().toFile(file);
      const text = `what is ${attachDroppedImages(file)}`;
      const sendMessage = vi.fn(async (_text: string, _context: unknown, _images?: string[]) => 'ok');
      const submit = vi.fn(async (value: string, options?: { execute: (text: string) => Promise<void> }) => {
        await options?.execute(value);
        return { kind: 'completed' };
      });
      const agent = {
        getInstanceId: () => 'main', getSession: () => ({ submit }), getMessages: () => [], sendMessage,
        canAcceptSteering: () => true, getTurnSnapshot: () => ({}),
        getTokenManager: () => ({ updateTokenCount: vi.fn(), getContextUsagePercentage: () => 0 }),
        getContextMessages: () => [],
      } as any;
      let handlers!: ReturnType<typeof useInputHandlers>;
      function Harness() {
        handlers = useInputHandlers(null,
          { id: 'main', kind: 'primary', agent, activityStream: new ActivityStream(), isAvailable: () => true },
          { addMessage: vi.fn(), setContextUsage: vi.fn() } as unknown as AppActions, terminal);
        return null;
      }
      mounted.push(render(<Harness />, { stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
        debug: true, exitOnCtrlC: false, patchConsole: false }));
      await vi.waitFor(() => expect(handlers).toBeDefined());
      await handlers.handleInterjection(text);

      expect(submit).toHaveBeenCalledExactlyOnceWith(text, expect.objectContaining({ mode: 'follow_up' }));
      expect(sendMessage.mock.calls[0]![0]).toBe(text);
      const images = sendMessage.mock.calls[0]![2]!;
      expect(images).toHaveLength(1);
      expect((await sharp(Buffer.from(images[0]!, 'base64')).metadata()).width).toBe(9);
    } finally {
      clearImageAttachments();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
