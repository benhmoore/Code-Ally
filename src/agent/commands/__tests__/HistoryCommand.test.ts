import { expect, it, vi } from 'vitest';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { Message } from '@shared/index.js';
import { HistoryCommand } from '../HistoryCommand.js';
import { resultText } from './helpers/resultText.js';

it('shows the submitted discussion and structured outcomes while paging through raw transcript records', async () => {
  const messages: Message[] = [
    { role: 'user', content: 'private hook', metadata: { submittedContent: 'Fix the registry' } },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'a', type: 'function', function: { name: 'apply-patch', arguments: {} } },
    ] },
    { role: 'tool', name: 'agent', tool_call_id: 'b', content: 'private wire',
      metadata: { tool_result: { b: { content: 'private report' } } } },
    { role: 'tool', name: 'read', tool_call_id: 'c', content: 'private legacy payload', is_error: true },
    { role: 'user', content: 'private delivery', metadata: { source: 'agent' } },
    { role: 'user', content: 'private JSON', metadata: { backgroundTaskResult: true,
      tool_result: { a: { content: 'private context', display_content: 'Updated registry.ts' } } } },
    { role: 'system', content: 'private instructions' },
    { role: 'assistant', content: 'All done' },
  ];
  const getTranscriptPage = vi.fn()
    .mockResolvedValueOnce({ messages, nextCursor: 1, totalMessages: 9 })
    .mockResolvedValueOnce({ messages: [{ role: 'system', content: 'private' }], nextCursor: null, totalMessages: 9 });
  const services = { get: () => ({ getCurrentSession: () => 'test', getTranscriptPage }) } as unknown as ServiceRegistry;
  const command = new HistoryCommand();
  const response = resultText(await command.execute([], [], services));
  expect(response).toContain('Fix the registry');
  expect(response).toContain('Updated registry.ts');
  expect(response).toContain('**tool:read**\nerror');
  expect(response).toContain('All done');
  expect(response).not.toContain('private');
  expect(resultText(await command.execute(['older'], [], services))).toContain('No visible messages');
  expect(getTranscriptPage.mock.calls[1]?.[1]).toBe(1);
});
