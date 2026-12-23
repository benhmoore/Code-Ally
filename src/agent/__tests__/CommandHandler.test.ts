import { describe, expect, it, vi } from 'vitest';
import { markdownCommand } from '@marketplace/MarkdownCommandLoader.js';
import { CompletionProvider } from '@services/CompletionProvider.js';
import { agree, commandSession } from '../commands/__tests__/helpers/commandSession.js';
import { resultText } from '../commands/__tests__/helpers/resultText.js';

describe('running a command', () => {
  it('is not particular about case and space', async () => {
    const { run } = commandSession();
    expect(await run('  /HELP  ')).toEqual({ kind: 'open', surface: { kind: 'help' } });
  });

  it.each([
    ['/moddel', 'Unknown command /moddel. Did you mean /model?'],
    ['/config sett x=1', '/config has no action "sett". Did you mean /config set?'],
    ['/quux', 'Unknown command /quux. Use /help to see them all.'],
    ['/exit now', '/exit takes no arguments'],
  ])('answers %s with what was meant', async (input, message) => {
    expect(await commandSession().run(input)).toEqual({ kind: 'error', message });
  });

  it.each([
    ['/task', '/task was renamed to /processes'],
    ['/task kill 1', '/task kill was renamed to /processes stop'],
    ['/init', '/init was renamed to /config setup'],
    ['/add-dir ../x', '/add-dir was renamed to /dirs add'],
    ['/memory forget idea', '/memory forget was renamed to /memory remove'],
    ['/history', '/history was removed. Scroll the conversation to read it.'],
  ])('says where %s went', async (input, message) => {
    expect(await commandSession().run(input)).toEqual({ kind: 'error', message });
  });

  it('gives an error of the command as its result', async () => {
    const { run } = commandSession({ memory_service: { list: async () => { throw new Error('disk is gone'); } } });
    expect(await run('/memory list')).toEqual({ kind: 'error', message: 'disk is gone' });
    expect(await run('/todo add x')).toEqual({ kind: 'error', message: 'The todo list is unavailable' });
  });

  it('leaves the shutdown to the terminal', async () => {
    expect(await commandSession().run('/exit')).toEqual({ kind: 'exit' });
  });
});

describe('in the conversation of an agent', () => {
  it('runs what applies there and sends the rest to the main conversation', async () => {
    const { run } = commandSession();
    expect(await run('/debug', 'child')).toEqual({
      kind: 'error', message: '/debug is about the main conversation. Go back to main to use it.',
    });
    expect(await run('/help', 'child')).toMatchObject({ kind: 'open' });
  });

  it('suggests, completes and explains only those', async () => {
    const { run, registry, commands } = commandSession();
    const provider = new CompletionProvider(registry);
    const complete = async (input: string) => (await provider.getCompletions(input, input.length, true)).map(({ value }) => value);
    expect(await complete('/')).toEqual(['clear', 'compact', 'exit', 'help']);
    expect(await complete('/config ')).toEqual([]);
    expect(await complete('/help ')).not.toContain('config');
    expect(commands.searchHelp('config', true)).toEqual([]);
    expect(await run('/moddel', 'child')).toMatchObject({ message: expect.stringContaining('Use /help') });
  });
});

describe('/help', () => {
  it('explains one command by its name, and otherwise whatever mentions the words', async () => {
    const { run } = commandSession();
    const one = resultText(await run('/help /MODEL'));
    expect(one).toContain('/model vision');
    expect(one).not.toContain('/memory');
    expect(resultText(await run('/help clipboard-nonsense'))).toContain('No help about');
    expect(resultText(await run('/help web address'))).toContain('/open');
  });
});

describe('a command of a plugin', () => {
  const review = markdownCommand('ReviewFiles', 'fixture', '---\ndescription: Review files\nallowed-tools: Read, Bash(git diff:*)\n---\nReview $ARGUMENTS');

  it('is sent as a prompt with the tools it may use', async () => {
    const { commands, run } = commandSession();
    expect(commands.add(review)).toBe(true);
    expect(await run('/reviewfiles src/a.ts  and "b"')).toEqual({
      kind: 'submit', prompt: 'Review src/a.ts  and "b"', allowedTools: ['Read', 'Bash(git diff:*)'],
    });
    expect(resultText(await run('/help plugins'))).toContain('Review files');
  });

  it('belongs to its session and cannot take or remove a name of Ally', async () => {
    const { commands } = commandSession();
    commands.add(review);
    expect(commands.add(review)).toBe(false);
    expect(commands.add({ ...review, name: 'help' })).toBe(false);
    expect(commands.remove('help')).toBe(false);
    expect(commandSession().commands.get('reviewfiles')).toBeUndefined();
    expect(commands.remove('reviewfiles')).toBe(true);
    expect(commands.get('reviewfiles')).toBeUndefined();
  });
});

describe('what is hard to reverse', () => {
  const change = vi.fn();
  const task = { id: 't1', title: 'Nightly check', schedule: { type: 'daily', time: '03:00', timezone: 'UTC' }, run_prompt: 'Inspect tests' };
  const todos = [{ id: '1', task: 'Write', status: 'completed' }];
  const clearConversation = vi.fn();
  const { run } = commandSession({
    config_manager: {
      getConfig: () => ({ temperature: 0.4 }), hasKey: (key: string) => key === 'temperature', unknownSetting: (key: string) => new Error(`No setting "${key}"`),
      resetField: change, reset: change,
    },
    todo_manager: { getTodos: () => todos, getCompletedTodos: () => todos, clearTodos: change },
    memory_service: { recall: async ({ name }: { name: string }) => name === 'idea' ? [{ name }] : [], delete: change },
    scheduled_task_manager: { listCurrentProject: async () => [task], delete: change, deleteAllCurrentProject: change },
    mcp_server_manager: { getServerConfig: (name: string) => name === 'demo' ? {} : undefined, removeServerConfig: change },
    prompt_library_manager: { getPrompt: async (id: string) => id === 'saved' ? { id, title: 'Saved' } : undefined, getPrompts: async () => [{}, {}], deletePrompt: change, clearAllPrompts: change },
    bash_process_manager: { getProcess: (id: string) => id === 'p1' ? { status: 'running', command: 'sleep 100' } : undefined, killProcess: change },
    run_supervisor: { listResumableRuns: async () => [{ runId: 'r1', objective: 'Ship it' }], resumeRun: change },
    marketplace_manager: { listMarketplaces: async () => [{ name: 'shop' }], listAvailablePlugins: async () => [{ marketplace: 'shop', name: 'tool' }], removeMarketplace: change },
    plugin_lifecycle: { find: (name: string) => name === 'tool' ? { pluginName: 'tool' } : undefined, install: change, remove: change },
  }, { clearConversation });

  it.each([
    ['/config reset', 'Reset all settings?', 'Reset'],
    ['/config reset temperature', 'Reset "Temperature"?', 'Reset'],
    ['/todo clear all', 'Clear all todos?', 'Clear'],
    ['/todo clear', 'Clear completed todos?', 'Clear'],
    ['/memory REMOVE idea', 'Remove memory "idea"?', 'Remove'],
    ['/schedule run t1', 'Run "Nightly check" now?', 'Run'],
    ['/schedule remove t1', 'Remove "Nightly check"?', 'Remove'],
    ['/schedule clear', 'Remove 1 scheduled task?', 'Remove'],
    ['/schedule install', 'Install the scheduler?', 'Install'],
    ['/schedule uninstall', 'Uninstall the scheduler?', 'Uninstall'],
    ['/mcp remove demo', 'Remove server "demo"?', 'Remove'],
    ['/prompt remove saved', 'Remove prompt "Saved"?', 'Remove'],
    ['/prompt clear', 'Remove all 2 saved prompts?', 'Remove'],
    ['/processes stop p1', 'Stop this command?', 'Stop'],
    ['/run resume r1', 'Resume this objective?', 'Resume'],
    ['/marketplace install tool', 'Install "tool" from shop?', 'Install'],
    ['/marketplace remove tool', 'Remove plugin "tool"?', 'Remove'],
    ['/marketplace remove shop', 'Remove marketplace "shop"?', 'Remove'],
    ['/clear', 'Clear this conversation?', 'Clear'],
  ])('%s asks first', async (input, question, verb) => {
    expect(await run(input)).toMatchObject({ kind: 'confirm', question: { question, verb, effect: expect.stringMatching(/\.$/) } });
    expect(change).not.toHaveBeenCalled();
    expect(clearConversation).not.toHaveBeenCalled();
  });

  it.each([
    '/config reset nosuch', '/memory remove nosuch', '/schedule remove nosuch', '/schedule run nosuch', '/mcp remove nosuch',
    '/prompt remove nosuch', '/processes stop nosuch', '/run resume nosuch', '/marketplace install nosuch', '/marketplace remove nosuch',
  ])('%s asks nothing about what is not there', async input => {
    expect(await run(input)).toMatchObject({ kind: 'error', message: expect.stringContaining('"nosuch"') });
  });

  it('happens once someone agrees', async () => {
    await agree(await run('/clear'));
    expect(clearConversation).toHaveBeenCalledOnce();
  });
});
