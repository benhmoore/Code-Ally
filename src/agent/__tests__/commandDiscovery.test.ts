import { describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { CompletionProvider } from '@services/CompletionProvider.js';
import { DynamicPluginCommand } from '../../marketplace/MarkdownCommandLoader.js';
import { walk } from '../../ui/pages/__tests__/helpers/walk.js';
import { filterRows } from '../../ui/pages/rows.js';
import { helpPage } from '../../ui/surfaces/help.js';
import { CommandHandler } from '../CommandHandler.js';
import type { CommandExecutionContext } from '../commands/types.js';
import { resultText } from '../commands/__tests__/helpers/resultText.js';

function setup() {
  const service = new ServiceRegistry();
  const activityStream = new ActivityStream();
  service.registerInstance('activity_stream', activityStream);
  const clearConversation = vi.fn();
  const route = { id: 'main', kind: 'primary', activityStream, agent: { clearConversation } } as unknown as CommandExecutionContext['route'];
  const handler = new CommandHandler(null, service, true);
  const provider = new CompletionProvider(undefined, handler.registry);
  const run = (input: string) => handler.handleCommand(input, [], { route });
  const complete = async (input: string, child = false) =>
    (await provider.getCompletions(input, input.length, child)).map(item => item.value);
  return { handler, service, clearConversation, run, complete };
}

describe('command discovery and execution', () => {
  it('opens interactive help and keeps exact topic queries focused', async () => {
    const { run, handler } = setup();
    expect(await run('/help')).toEqual({ kind: 'open', surface: { kind: 'help' } });
    const reply = resultText(await run('/help /MODEL'));
    expect(reply).toContain('/model vision');
    expect(reply).not.toContain('/history');
    const rows = await walk(helpPage({ commands: handler.registry, child: false })).rows();
    expect(filterRows(rows, '/model vision').map(row => row.id)).toContainEqual(expect.stringMatching(/^\/model vision/));
    expect(filterRows(rows, 'nonsense')).toEqual([]);
  });

  it('suggests registered actions and filters both help and commands in child conversations', async () => {
    const { complete, handler } = setup();
    expect(await complete('/MODEL ')).toEqual(['ally', 'effort', 'service', 'vision']);
    expect(await complete('/memory ')).toEqual(['forget', 'list', 'show']);
    expect(await complete('/skill ')).toContain('reload');
    expect(await complete('/marketplace ')).toContain('install');
    expect(await complete('/help ')).toEqual(expect.arrayContaining(['marketplace', 'memory', 'mcp']));
    expect(await complete('/', true)).toEqual(['clear', 'compact', 'exit', 'help']);
    expect(await complete('/config ', true)).toEqual([]);
    expect(await complete('/help ', true)).not.toContain('config');
    expect(handler.registry.searchHelp('config', true)).toEqual([]);
  });

  it('keeps plugin additions local to their handler and protects builtins', async () => {
    const { handler, complete, run } = setup();
    const plugin = new DynamicPluginCommand('ReviewFiles', 'Fixture', 'Review files', 'Review', []);
    expect(handler.registerDynamicCommand(plugin)).toBe(true);
    expect(handler.registerDynamicCommand(plugin)).toBe(false);
    expect(handler.unregisterDynamicCommand('/help')).toBe(false);
    expect(await complete('/rev')).toContain('reviewfiles');
    expect(await setup().complete('/rev')).not.toContain('reviewfiles');
    expect(resultText(await run('/help plugins'))).toContain('Review files');
    expect(resultText(await run('/ReviewFiles'))).toBe('Review');
    expect(handler.unregisterDynamicCommand('ReviewFiles')).toBe(true);
    expect(await complete('/rev')).not.toContain('reviewfiles');
  });

  it('asks about what is hard to reverse before any service is called', async () => {
    const { run, clearConversation, service } = setup();
    const change = vi.fn();
    const task = { id: 't1', title: 'Nightly check', schedule: { type: 'daily', time: '03:00', timezone: 'UTC' }, run_prompt: 'Inspect tests' };
    const todos = [{ id: '1', task: 'Write', status: 'completed' }];
    for (const [name, instance] of Object.entries({
      config_manager: { getConfig: () => ({}), resetField: change, reset: change },
      todo_manager: { getTodos: () => todos, getCompletedTodos: () => todos, setTodos: change },
      memory_service: { recall: async () => [{ name: 'idea' }], delete: change },
      scheduled_task_manager: { listCurrentProject: async () => [task], delete: change },
      mcp_server_manager: { getServerConfig: () => ({}), removeServerConfig: change },
      prompt_library_manager: { getPrompt: async () => ({ id: 'saved', title: 'Saved' }), deletePrompt: change },
    })) service.registerInstance(name as 'agent', instance as never);
    for (const [input, question] of [
      ['/config reset', 'Reset all settings?'],
      ['/config reset temperature', 'Reset "Temperature"?'],
      ['/todo clear all', 'Clear all todos?'],
      ['/todo clear', 'Clear completed todos?'],
      ['/memory DELETE idea', 'Forget "idea"?'],
      ['/schedule remove t1', 'Delete "Nightly check"?'],
      ['/schedule clear', 'Delete 1 scheduled task?'],
      ['/schedule remove-all', 'Delete 1 scheduled task?'],
      ['/mcp remove demo', 'Remove "demo"?'],
      ['/prompt delete saved', 'Delete prompt "Saved"?'],
      ['/clear', 'Clear this conversation?'],
    ]) expect(await run(input!), input).toMatchObject({ kind: 'confirm', question: { question } });
    expect(await run('/clear extra')).toMatchObject({ kind: 'error', message: expect.stringContaining('Usage') });
    expect(change).not.toHaveBeenCalled();
    expect(clearConversation).not.toHaveBeenCalled();
    const asked = await run('/clear');
    if (asked?.kind === 'confirm') await asked.act();
    expect(clearConversation).toHaveBeenCalledOnce();
  });
});
