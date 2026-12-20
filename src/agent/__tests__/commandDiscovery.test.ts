import { describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { CompletionProvider } from '@services/CompletionProvider.js';
import { ActivityEventType } from '@shared/index.js';
import { DynamicPluginCommand } from '../../marketplace/MarkdownCommandLoader.js';
import { helpPage } from '../../ui/components/helpPage.js';
import { CommandHandler } from '../CommandHandler.js';
import type { CommandExecutionContext } from '../commands/types.js';

function setup() {
  const service = new ServiceRegistry();
  const activityStream = new ActivityStream();
  service.registerInstance('activity_stream', activityStream);
  const clearConversation = vi.fn();
  const route = { id: 'main', kind: 'primary', activityStream, agent: { clearConversation } } as unknown as CommandExecutionContext['route'];
  const handler = new CommandHandler(null, service, true);
  const provider = new CompletionProvider(undefined, handler.registry);
  const run = (input: string, confirmed = false) => handler.handleCommand(input, [], { route, confirmed });
  const complete = async (input: string, child = false) =>
    (await provider.getCompletions(input, input.length, child)).map(item => item.value);
  return { handler, activityStream, clearConversation, run, complete };
}

describe('command discovery and execution', () => {
  it('opens interactive help and keeps exact topic queries focused', async () => {
    const { run, handler, activityStream } = setup();
    const emit = vi.spyOn(activityStream, 'emit');
    expect(await run('/help')).toEqual({ handled: true });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: ActivityEventType.COMMAND_MENU_REQUEST, data: expect.objectContaining({ menu: 'help' }),
    }));
    const reply = await run('/help /MODEL');
    expect(reply.response).toContain('/model vision');
    expect(reply.response).not.toContain('/history');
    const search = helpPage(false, handler.registry).rows[0]!.open!().input!;
    expect(search.next('model').rows.every(row => row.label.startsWith('/model'))).toBe(true);
    expect(search.next('model vision').rows).toHaveLength(1);
    expect(search.next('nonsense').rows[0]?.back).toBe(true);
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
    expect((await run('/help plugins')).response).toContain('Review files');
    expect((await run('/ReviewFiles')).response).toBe('Review');
    expect(handler.unregisterDynamicCommand('ReviewFiles')).toBe(true);
    expect(await complete('/rev')).not.toContain('reviewfiles');
  });

  it.each([
    ['/config reset', 'Reset app settings to defaults'],
    ['/config reset temperature', 'Reset temperature to its default value'],
    ['/todo clear all', 'Clear all todos'],
    ['/todo clear', 'Clear completed todos'],
    ['/memory DELETE idea', 'Delete a memory · idea'],
    ['/schedule clear', 'Delete all scheduled tasks'],
    ['/schedule remove-all', 'Delete all scheduled tasks'],
    ['/mcp remove demo', 'Remove server and config · demo'],
    ['/prompt delete saved', 'Delete a prompt · saved'],
  ])('requests confirmation for %s before calling services', async (input, expected) => {
    expect((await setup().run(input)).confirm).toContain(expected);
  });

  it('only clears the foreground history after explicit approval', async () => {
    const { run, clearConversation } = setup();
    expect((await run('/clear')).confirm).toContain('Permanently clear the saved history of this conversation');
    expect((await run('/clear extra')).response).toContain('Usage');
    expect(clearConversation).not.toHaveBeenCalled();
    await run('/clear', true);
    expect(clearConversation).toHaveBeenCalledOnce();
  });
});
