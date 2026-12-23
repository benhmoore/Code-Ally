import os from 'node:os';
import path from 'node:path';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandHandler } from '@agent/CommandHandler.js';
import { PERMISSION_MESSAGES } from '@config/constants.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ConversationInputQueue } from '@services/ConversationInputQueue.js';
import type { ConversationRoute } from '@services/ConversationRoute.js';
import { ConversationViewStore } from '@services/ConversationViewStore.js';
import { attachDroppedImages, clearImageAttachments } from '@services/ImageAttachments.js';
import { ModelCapabilitiesIndex } from '@services/ModelCapabilitiesIndex.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { SessionRuntime } from '@services/SessionRuntime.js';
import { ActivityEventType, type ActivityEvent, type Message } from '@shared/index.js';
import { parsePrompt } from '@utils/parsePrompt.js';
import { createSubmitter, NO_MODEL, type SubmitIntent } from '../submit.js';

vi.mock('@utils/terminal.js', async importOriginal => ({
  ...await importOriginal<typeof import('@utils/terminal.js')>(), sendTerminalNotification: vi.fn(),
}));
vi.mock('@services/projectMemory.js', () => ({ saveMemory: vi.fn(() => 'ALLY.md') }));
const { saveMemory } = await import('@services/projectMemory.js');

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'submit-'));
  await writeFile(path.join(directory, 'a.ts'), 'text');
  vi.spyOn(ModelCapabilitiesIndex.getInstance(), 'load').mockResolvedValue();
});
afterEach(async () => {
  clearImageAttachments();
  vi.restoreAllMocks();
  vi.mocked(saveMemory).mockClear();
  await rm(directory, { recursive: true, force: true });
});

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/** A conversation with a real queue, and an agent that notes what reaches it. */
function setup({ busy = false, model = 'fixture' as string | null, available = true, id = 'main', commandResult = undefined as unknown,
  services = {} as Record<string, unknown> } = {}) {
  const done: string[] = [];
  const recorded: Message[] = [];
  const events: ActivityEvent[] = [];
  const activityStream = new ActivityStream();
  activityStream.subscribe('*', event => events.push(event));
  const view = new ConversationViewStore(activityStream, () => recorded, () => []);
  const input = new ConversationInputQueue(() => busy);
  const session = new SessionRuntime({
    view, input, execute: async text => text, resume: () => {}, cancel: () => {}, close: async () => {},
    isProcessing: () => busy, isInterruptible: () => busy,
    steer: text => { if (busy) done.push(`steer ${text}`); return busy; },
  });
  const agent = {
    getSession: () => session, getInstanceId: () => `${id}-owner`, getAgentName: () => id, getScopedRegistry: () => undefined,
    getMessages: () => recorded, getContextMessages: () => recorded,
    canAcceptSteering: () => busy, getModelClient: () => ({ modelName: model, endpoint: 'http://fixture.invalid' }),
    getTurnSnapshot: vi.fn((): Record<string, unknown> => ({})),
    getTokenManager: () => ({ updateTokenCount: () => {}, getContextUsagePercentage: () => 12 }),
    getToolManager: () => ({ getTool: () => ({ visibleInChat: true }), executeTool: async (name: string, args: Record<string, unknown>) => {
      done.push(`${name} ${args.command ?? args.file_path ?? args.paths}`);
      return { success: true, content: '', error: '' };
    } }),
    addMessage: (message: Message) => { recorded.push(message); },
    recordTogether: async (messages: Message[]) => { recorded.push(...messages); },
    sendMessage: vi.fn(async (text: string, context: { attach?: () => Promise<void> }, _images?: string[]) => {
      done.push(`message ${text}`);
      await context.attach?.();
      return 'ok';
    }),
  };
  const route = { id, kind: id === 'main' ? 'primary' : 'child', agent, activityStream, isAvailable: () => available } as unknown as ConversationRoute;
  const handleCommand = vi.fn(async (text: string, ..._rest: unknown[]) => {
    done.push(`command ${text}`);
    if (commandResult instanceof Error) throw commandResult;
    return commandResult;
  });
  const history = { addCommand: vi.fn() };
  const terminal = { open: vi.fn(), insert: vi.fn(), resume: vi.fn(async () => {}), exit: vi.fn() };
  const notify = vi.fn();
  const submitter = createSubmitter({
    registry: { get: (name: string) => services[name] ?? null } as unknown as ServiceRegistry,
    commands: { handleCommand } as unknown as CommandHandler, history: history as never, terminal, notify,
  });
  return {
    submitter, route, agent, session, done, recorded, events, handleCommand, history, terminal, notify,
    submit: (text: string, intent: SubmitIntent = 'send') => submitter.submit(intent, parsePrompt(text), route),
    endTurn: async () => { busy = false; input.drain(); await session.whenIdle(); },
    conversation: () => session.getSnapshot().messages.map(({ role, content, metadata }) => [role, content, ...(metadata ? [metadata] : [])]),
    statuses: () => events.filter(({ type }) => type === ActivityEventType.STATUS_MESSAGE).map(({ data }) => data),
  };
}

describe('where a prompt goes', () => {
  /** What happens at once, and what happens when the turn has ended. */
  const table: Array<[string, string, SubmitIntent, string[], string[]]> = [
    ['command', '/help', 'send', ['command /help'], []],
    ['command', '/help', 'queue', [], ['command /help']],
    ['shell', '!ls', 'send', ['bash ls'], []],
    ['shell', '!ls', 'queue', [], ['bash ls']],
    ['shell', '!ls', 'background-and-send', ['bash ls'], []],
    ['memory', '# note', 'send', ['memory note'], []],
    ['memory', '# note', 'queue', [], ['memory note']],
    ['message', 'hello', 'send', ['steer hello'], []],
    ['message', 'hello', 'queue', [], ['message hello']],
    ['message', 'hello', 'background-and-send', ['steer hello'], []],
    ['message with a file', 'see @FILE', 'send', [], ['message see @FILE', 'read FILE']],
    ['message with a file', 'see @FILE', 'queue', [], ['message see @FILE', 'read FILE']],
  ];
  const fill = (text: string) => text.replace('FILE', path.join(directory, 'a.ts'));

  it.each(table)('%s %j with the intent %s', async (_name, text, intent, during, after) => {
    vi.mocked(saveMemory).mockImplementation(note => { ui.done.push(`memory ${note}`); return 'ALLY.md'; });
    const ui = setup({ busy: true });
    void ui.submit(fill(text), intent);
    await tick();
    expect(ui.done).toEqual(during.map(fill));
    expect(ui.session.getSnapshot().pendingInputs.map(input => input.text)).toEqual(after.length ? [fill(text)] : []);
    await ui.endTurn();
    expect(ui.done).toEqual([...during, ...after].map(fill));
    expect(ui.history.addCommand).toHaveBeenCalledExactlyOnceWith(fill(text));

    const idle = setup();
    vi.mocked(saveMemory).mockImplementation(note => { idle.done.push(`memory ${note}`); return 'ALLY.md'; });
    await idle.submit(fill(text), intent);
    expect(idle.done).toEqual([...during, ...after].map(step => fill(step.replace('steer', 'message'))));
  });

  it('is said when a message has to wait although it was not meant to', async () => {
    const ui = setup({ busy: true });
    void ui.submit(fill('see @FILE'));
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith('Queued: a message with files is sent when the turn ends');
    void ui.submit(fill('see @FILE'), 'queue');
    void ui.submit('plain');
    expect(ui.notify).toHaveBeenCalledOnce();
  });

  it('is decided again for a queued prompt that was edited', async () => {
    const ui = setup({ busy: true });
    void ui.submit('hello', 'queue');
    ui.session.editPending(ui.session.getSnapshot().pendingInputs[0]!.id, '!ls');
    await ui.endTurn();
    expect(ui.done).toEqual(['bash ls']);
  });

  it('is the conversation it was written in, which is told apart by its agent', async () => {
    const ui = setup({ busy: true, id: 'child-call' });
    await ui.submit('change the task');
    expect(ui.done).toEqual(['steer change the task']);
    expect(ui.events.at(-1)).toMatchObject({
      type: ActivityEventType.USER_INTERJECTION, parentId: 'root', data: { message: 'change the task', targetAgent: 'child-call' },
    });
    const main = setup({ busy: true });
    await main.submit('keep this here');
    expect(main.events.at(-1)).toMatchObject({ data: { targetAgent: 'main' } });
  });

  it('moves only the commands of its own agent to the background first', async () => {
    const backgroundForeground = vi.fn();
    const ui = setup({ id: 'child', services: { bash_process_manager: { backgroundForeground } } });
    backgroundForeground.mockImplementation(owner => { ui.done.push(owner); });
    await ui.submit('next instruction', 'background-and-send');
    expect(ui.done).toEqual(['child-owner', 'message next instruction']);
  });
});

describe('a prompt that cannot be sent', () => {
  it('is refused at once without a model, except for what needs none', () => {
    const ui = setup({ model: null });
    expect(ui.submit('hello')).toBeUndefined();
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(NO_MODEL, { failed: true });
    expect(ui.history.addCommand).not.toHaveBeenCalled();
    for (const text of ['/config setup', '!ls', '# note']) expect(ui.submit(text)).toBeInstanceOf(Promise);
  });

  it('is refused when its agent has finished', () => {
    const ui = setup({ available: false });
    expect(ui.submit('late follow-up')).toBeUndefined();
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining('has finished'), { failed: true });
    expect(ui.done).toEqual([]);
  });

  it('is refused when there is nothing in it', () => {
    const ui = setup();
    for (const text of ['!', '#', ' ']) expect(ui.submit(text)).toBeUndefined();
    expect(ui.done).toEqual([]);
  });
});

describe('an instruction for an agent', () => {
  it('is a message, whatever it begins with', async () => {
    const ui = setup({ id: 'child' });
    await ui.submitter.instruct('!important: use another name', ui.route);
    expect(ui.done).toEqual(['message !important: use another name']);
  });
});

describe('a turn nobody asked for', () => {
  it('is not in the queue that can be edited, and is told apart from a prompt', async () => {
    const ui = setup({ busy: true });
    void ui.submitter.wake('The build finished', ui.route);
    expect(ui.session.getSnapshot().pendingInputs).toEqual([]);
    await ui.endTurn();
    expect(ui.agent.sendMessage).toHaveBeenCalledExactlyOnceWith('The build finished', { taskWake: true }, undefined);
    expect(ui.history.addCommand).not.toHaveBeenCalled();
  });
});

describe('what a command did', () => {
  const run = async (commandResult: unknown) => {
    const ui = setup({ commandResult });
    await ui.submit('/command');
    return ui;
  };

  it('stays out of the conversation when there is nothing to read', async () => {
    const none = await run({ kind: 'none' });
    expect([none.statuses(), none.conversation()]).toEqual([[], []]);
    const notice = await run({ kind: 'notice', text: 'Directory added' });
    expect([notice.statuses(), notice.conversation()]).toEqual([[{ message: 'Directory added', transient: true }], []]);
  });

  it('is shown under the command when it is an answer or an error', async () => {
    expect((await run({ kind: 'report', markdown: '**Usage**' })).conversation()).toEqual([
      ['user', '/command'], ['assistant', '**Usage**', { isCommandResponse: true }],
    ]);
    const failed = [['user', '/command'], ['assistant', 'No such prompt', { isError: true }]];
    expect((await run({ kind: 'error', message: 'No such prompt' })).conversation()).toEqual(failed);
    expect((await run(new Error('No such prompt'))).conversation()).toEqual(failed);
  });

  it('shows how it is typed when it was typed wrong', async () => {
    expect((await run({ kind: 'error', message: 'Missing name', usage: '/memory show <name>' })).conversation().at(-1))
      .toEqual(['assistant', 'Missing name\nUsage: /memory show <name>', { isError: true }]);
  });

  it('goes to the terminal when it opens, asks, inserts, resumes or exits', async () => {
    expect((await run({ kind: 'exit' })).terminal.exit).toHaveBeenCalledOnce();
    const question = { question: 'Clear?', effect: '', verb: 'Clear' }, act = vi.fn();
    const opened = await run({ kind: 'open', surface: { kind: 'todos' } });
    expect(opened.terminal.open).toHaveBeenCalledExactlyOnceWith({ kind: 'todos' });
    const asked = await run({ kind: 'confirm', question, act });
    expect(asked.terminal.open).toHaveBeenCalledExactlyOnceWith({ kind: 'confirm', confirmation: { ...question, run: expect.any(Function) } });
    expect(act).not.toHaveBeenCalled();
    const inserted = await run({ kind: 'insert', text: 'Write the notes' });
    expect(inserted.terminal.insert).toHaveBeenCalledExactlyOnceWith('Write the notes');
    const resumed = await run({ kind: 'resume', sessionId: 'b' });
    expect(resumed.terminal.resume).toHaveBeenCalledExactlyOnceWith('b');
    for (const ui of [opened, asked, inserted, resumed]) expect(ui.conversation()).toEqual([]);
    resumed.terminal.resume.mockRejectedValueOnce(new Error('The session file is damaged'));
    await resumed.submit('/command');
    expect(resumed.conversation().at(-1)![1]).toBe('The session file is damaged');
  });

  describe('when it is a prompt', () => {
    const commandResult = { kind: 'submit', prompt: 'Review the changes in src', allowedTools: ['Read'] };
    const sent = ['Review the changes in src', { submittedContent: '/review src', allowedTools: ['Read'] }, undefined];

    it('is sent with what the command allows, and shown as the command', async () => {
      const ui = setup({ commandResult });
      await ui.submit('/review src');
      expect(ui.agent.sendMessage).toHaveBeenCalledExactlyOnceWith(...sent);
      expect(ui.history.addCommand).toHaveBeenCalledExactlyOnceWith('/review src');
      expect(ui.conversation()).toEqual([]);
    });

    it('waits for the end of the turn as the command, because it cannot steer', async () => {
      const ui = setup({ commandResult, busy: true });
      void ui.submit('/review src');
      await tick();
      expect(ui.agent.sendMessage).not.toHaveBeenCalled();
      expect(ui.session.getSnapshot().pendingInputs.map(({ text }) => text)).toEqual(['/review src']);
      await ui.endTurn();
      expect(ui.agent.sendMessage).toHaveBeenCalledExactlyOnceWith(...sent);
    });

    it('goes back to the prompt when no model is chosen', async () => {
      const ui = setup({ commandResult, model: null });
      await ui.submit('/review src');
      expect(ui.notify).toHaveBeenCalledExactlyOnceWith(NO_MODEL, { failed: true });
      expect(ui.terminal.insert).toHaveBeenCalledExactlyOnceWith('/review src');
      expect(ui.agent.sendMessage).not.toHaveBeenCalled();
    });
  });

  it('never shows a credential that was assigned with it', async () => {
    const input = '/config set api_key=UX-FAKE-CANARY=tail';
    const ui = setup({ commandResult: { kind: 'report', markdown: `Saved securely: ${input}` } });
    await ui.submit(input);
    expect(ui.handleCommand).toHaveBeenCalledWith(input, ui.route);
    expect(ui.conversation()[0]).toEqual(['user', '/config set api_key=[REDACTED]']);
    expect(JSON.stringify(ui.conversation())).not.toContain('UX-FAKE-CANARY');
  });
});

describe('a note', () => {
  it('is confirmed, or says why it was not saved', async () => {
    vi.mocked(saveMemory).mockReturnValueOnce('ALLY.md').mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });
    const ui = setup();
    await ui.submit('# use tabs');
    expect(saveMemory).toHaveBeenCalledWith('use tabs');
    expect(ui.statuses()).toEqual([{ message: 'Memory saved to ALLY.md', transient: true }]);
    await ui.submit('# again');
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith('Memory not saved: EACCES: permission denied', { failed: true });
  });
});

describe('what comes with a message', () => {
  const image = async (name: string, width: number) => {
    const file = path.join(directory, name);
    await sharp({ create: { width, height: 4, channels: 3, background: 'red' } }).png().toFile(file);
    return file;
  };
  const widths = (images: string[] = []) => Promise.all(images.map(async data => (await sharp(Buffer.from(data, 'base64')).metadata()).width));
  const sees = (supportsImages: boolean) =>
    vi.spyOn(ModelCapabilitiesIndex.getInstance(), 'getCapabilities').mockReturnValue({ supportsImages } as never);

  it('is the numbered images first, then the ones it mentions', async () => {
    sees(true);
    const mentioned = await image('b.png', 6);
    const text = `compare @${mentioned} with ${attachDroppedImages(await image('a.png', 9))}`;
    const ui = setup();
    await ui.submit(text);
    const [sent, context, images] = ui.agent.sendMessage.mock.calls[0]!;
    expect(sent).toBe(text);
    expect(await widths(images)).toEqual([9, 6]);
    expect(context.attach).toBeUndefined();
  });

  it('is read as a file when the model cannot see an image', async () => {
    sees(false);
    const file = await image('b.png', 6);
    const ui = setup();
    await ui.submit(`what is @${file}`);
    expect(ui.agent.sendMessage.mock.calls[0]![2]).toBeUndefined();
    expect(ui.done.at(-1)).toBe(`read ${file}`);
  });

  it('stops the message when an image cannot be read, with the way back to it', async () => {
    sees(true);
    const file = await image('b.png', 6);
    await chmod(file, 0o000);
    const ui = setup();
    await ui.submit(`what is @${file}`);
    expect(ui.agent.sendMessage).not.toHaveBeenCalled();
    expect(ui.conversation()[0]).toEqual(['user', `what is @${file}`]);
    expect(ui.conversation().at(-1)![1]).toMatch(/^Not sent, because an image could not be read: .*↑ to edit the message\.$/);
  });

  it('is shown with the message when an interrupt comes before the agent has it', async () => {
    let loaded!: () => void;
    vi.mocked(ModelCapabilitiesIndex.getInstance().load).mockReturnValue(new Promise(resolve => { loaded = resolve; }));
    const ui = setup();
    const sent = ui.submit('hello');
    await tick();
    ui.agent.getSession().cancel();
    loaded();
    await sent;
    expect(ui.agent.sendMessage).not.toHaveBeenCalled();
    expect(ui.conversation()).toEqual([
      ['user', 'hello'], ['assistant', 'Not sent, because it was interrupted. Press ↑ to edit the message.', { isError: true }],
    ]);
  });

  it('moves the list of things to do along when it is a file', async () => {
    const todos = [{ id: 't1', status: 'pending' }, { id: 't2', status: 'pending' }];
    const todo_manager = { getInProgressTodo: vi.fn((): unknown => null), getNextPendingTodo: () => todos[0], getTodos: () => todos, setTodos: vi.fn() };
    const ui = setup({ services: { todo_manager } });
    await ui.submit('no file here');
    expect(todo_manager.setTodos).not.toHaveBeenCalled();
    await ui.submit(`see @${path.join(directory, 'a.ts')}`);
    expect(todo_manager.setTodos).toHaveBeenCalledExactlyOnceWith([{ id: 't1', status: 'in_progress' }, { id: 't2', status: 'pending' }]);
    todo_manager.getInProgressTodo.mockReturnValue(todos[1]);
    await ui.submit(`see @${path.join(directory, 'a.ts')}`);
    expect(todo_manager.setTodos).toHaveBeenCalledOnce();
  });
});

describe('an interrupted turn', () => {
  it('offers to undo what was changed since the last prompt, ignoring what nobody wrote', async () => {
    const getPatchesSinceTimestamp = vi.fn(async () => [{}]);
    const ui = setup({ services: { patch_manager: { getPatchesSinceTimestamp } } });
    ui.recorded.push(
      { role: 'user', content: 'Edit', timestamp: 10 },
      { role: 'user', content: 'Evidence', timestamp: 20, metadata: { visionObservation: true } } as Message,
    );
    ui.agent.getTurnSnapshot.mockReturnValue({ terminationReason: 'interrupted' });
    ui.agent.sendMessage.mockResolvedValueOnce(PERMISSION_MESSAGES.USER_FACING_INTERRUPTION);
    await ui.submit('Edit');
    expect(getPatchesSinceTimestamp).toHaveBeenCalledWith(10);
    expect(ui.conversation().at(-1)![1]).toContain('/undo');
  });
});
