import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../agent/Agent.js';
import { OllamaClient } from '../../../llm/OllamaClient.js';
import { ToolManager } from '../../../tools/ToolManager.js';
import { DEFAULT_CONFIG } from '../../../config/defaults.js';
import { ActivityStream } from '../../../services/ActivityStream.js';
import { ModelCapabilitiesIndex } from '../../../services/ModelCapabilitiesIndex.js';
import { primaryRoute } from '../../../services/ConversationRoute.js';
import { ServiceRegistry } from '../../../services/ServiceRegistry.js';
import { MessageDisplay } from '../../components/MessageDisplay.js';
import { useConversationSelector } from '../../hooks/useConversationSelector.js';
import { parsePrompt } from '@utils/parsePrompt.js';
import { createSubmitter } from '../submit.js';

vi.mock('../../../utils/terminal.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../utils/terminal.js')>(),
  sendTerminalNotification: vi.fn(),
}));

class Stdout extends EventEmitter {
  columns = 100;
  rows = 40;
  frames: string[] = [];
  write = (frame: string) => { this.frames.push(frame); return true; };
}
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
function mount(stream = false) {
  vi.spyOn(ModelCapabilitiesIndex.getInstance(), 'load').mockResolvedValue();
  const activityStream = new ActivityStream();
  const client = new OllamaClient({ endpoint: 'http://fixture.invalid', modelName: 'fixture', contextSize: 8192, maxTokens: 1000 });
  const agent = new Agent(client, new ToolManager([]), activityStream, {
    config: { ...DEFAULT_CONFIG, model: 'fixture', stream_responses: stream, context_size: 8192 },
  });
  cleanups.push(() => agent.cleanup());
  const stdout = new Stdout();
  function Harness() {
    const messages = useConversationSelector(agent.getSession(), view => view.messages);
    return <Box flexDirection="column">{messages.map((message, index) =>
      <MessageDisplay key={message.id ?? index} message={message}/>)}</Box>;
  }
  const instance = render(<Harness/>, { stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false });
  cleanups.push(() => instance.unmount());
  const submitter = createSubmitter({
    registry: ServiceRegistry.getInstance(), commands: null,
    terminal: { open: () => {}, insert: () => {}, resume: async () => {} }, notify: () => {},
  });
  const route = primaryRoute(agent, activityStream);
  return {
    agent, stdout,
    wake: (text: string) => submitter.wake(text, [{ kind: 'arrival', from: 'command', status: 'done', subject: 'npm test' }], route),
    submit: (text: string) => submitter.submit('send', parsePrompt(text), route),
    /** Errors the model does not know about. */
    shownErrors: () => {
      const recorded = new Set(agent.getMessages().map(({ id }) => id));
      return agent.getSession().getSnapshot().messages.filter(({ id, metadata }) => metadata?.isError && !recorded.has(id));
    },
  };
}
function brokenStream() {
  let delivered = false;
  return new Response(new ReadableStream({ pull(controller) {
    if (!delivered) {
      delivered = true;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ message: { role: 'assistant', content: 'Retained partial evidence.' }, done: false }) + '\n'));
    } else controller.error(new TypeError('fixture connection terminated'));
  } }, { highWaterMark: 0 }));
}

describe('one owner presents terminal failures', () => {
  it('shows a failed wake error without flashing the internal report in any frame', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Fixture request rejected' }), { status: 400 })));
    const ui = mount();
    const report = '[Background watch] private shell output';
    await ui.wake(report);
    await vi.waitFor(() => expect(plain(ui.stdout.frames.at(-1) ?? '')).toContain('Fixture request rejected'));
    expect(ui.agent.getContextMessages().some(message => message.content === report)).toBe(true);
    expect(plain(ui.stdout.frames.join(''))).not.toContain('[Background watch]');
    expect(plain(ui.stdout.frames.join(''))).not.toContain('private shell output');
  });

  it.each(['http400', 'partial'] as const)('renders one canonical error audit for %s', async kind => {
    const fetch = vi.fn();
    if (kind === 'http400') fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Fixture request rejected' }), { status: 400 }));
    else fetch.mockResolvedValueOnce(brokenStream()).mockResolvedValueOnce(brokenStream());
    vi.stubGlobal('fetch', fetch);
    const ui = mount(kind === 'partial');
    await ui.submit('Run failure fixture');
    const outcome = ui.agent.getTurnSnapshot();
    expect(outcome.state).toBe('failed');
    expect(outcome.errorAuditId).toBeTruthy();
    const audits = ui.agent.getMessages().filter(message => message.metadata?.isError);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.id).toBe(outcome.errorAuditId);
    expect(ui.shownErrors()).toHaveLength(0);
    const needle = kind === 'http400' ? 'Fixture request rejected' : 'Model stream failed after one recovery attempt';
    await vi.waitFor(() => expect(plain(ui.stdout.frames.at(-1) ?? '').split(needle)).toHaveLength(2));
    if (kind === 'partial') expect(plain(ui.stdout.frames.at(-1) ?? '')).toContain('Retained partial evidence.');

    // A stale prior audit cannot hide an unrelated error before Agent admission.
    vi.spyOn(ui.agent, 'sendMessage').mockRejectedValueOnce(new Error('Preparation fixture failed'));
    await ui.submit('Try preparation');
    await vi.waitFor(() => expect(ui.shownErrors()).toHaveLength(1));
    expect(ui.shownErrors()[0]?.content).toBe('Error: Preparation fixture failed');
  });

  it('marks an interruption once, apart from failures', async () => {
    const ui = mount();
    vi.stubGlobal('fetch', vi.fn(async () => {
      ui.agent.interrupt({ kind: 'user_cancel' });
      throw new DOMException('Aborted', 'AbortError');
    }));
    await ui.submit('Cancel fixture');
    expect(ui.agent.getTurnSnapshot()).toMatchObject({ state: 'interrupted', errorAuditId: undefined });
    expect(ui.agent.getMessages().filter(message => message.metadata?.isError)).toHaveLength(0);
    expect(ui.shownErrors()).toHaveLength(0);
    expect(ui.agent.getSession().getSnapshot().marks).toMatchObject([{ kind: 'interrupted', text: expect.stringContaining('Interrupted') }]);
  });
});
