import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDownloadedPrices } from '../modelPricing.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';
import { OpenAIResponsesClient } from '../OpenAIResponsesClient.js';
import type { Message } from '../../types/index.js';

function client(modelName = 'gpt-5.4') {
  return new OpenAIResponsesClient({
    endpoint: 'https://api.openai.com',
    modelName,
    temperature: 0.3,
    contextSize: 32_000,
    maxTokens: 4_000,
    reasoningEffort: 'low',
    apiKey: 'test-key',
  });
}

describe('OpenAIResponsesClient stateless replay', () => {
  it('deduplicates covered messages and pending assistant output', () => {
    const transport = client() as any;
    const first: Message[] = [
      { id: 'system', role: 'system', content: 'Be precise.' },
      { id: 'user-1', role: 'user', content: 'Hello' },
    ];
    const prepared = transport.prepareInput(first, undefined);
    const result = transport.toResult({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] }],
      output_text: 'Hi',
      usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 7, cache_write_tokens: 2 } },
    }, prepared);

    expect(result.usage).toMatchObject({ promptTokens: 10, cacheReadTokens: 7, cacheWriteTokens: 2 });
    const next = transport.prepareInput([
      ...first,
      { id: 'assistant-1', role: 'assistant', content: 'Hi' },
    ], result.providerState);

    expect(next.persistentInput).toEqual([]);
    expect(next.coveredMessageIds).toContain('assistant-1');
    expect(next.input).toEqual(result.providerState.items);
  });

  it('removes SDK parsing fields from new output and previously saved tool calls', () => {
    const transport = client() as any;
    const call = {
      type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'agent',
      arguments: '{"parsed_arguments":"keep"}', status: 'completed',
    };
    const text = { type: 'output_text', text: 'Working', annotations: [] };
    const message = { type: 'message', role: 'assistant', phase: 'commentary', content: [text] };
    const reasoning = { type: 'reasoning', encrypted_content: 'opaque', summary: [] };
    const output = [
      reasoning, { ...call, parsed_arguments: null },
      { ...message, content: [{ ...text, parsed: { value: 1 } }] },
    ];
    const result = transport.toResult({ output, output_text: 'Working' }, transport.prepareInput([]));
    expect(result.providerState.items).toStrictEqual([reasoning, call, message]);

    const saved = { ...result.providerState, items: output };
    const next = transport.prepareInput([
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    ], saved);
    expect(next.input).toStrictEqual([
      reasoning, call, message, { type: 'function_call_output', call_id: 'call_1', output: 'done' },
    ]);
    expect(next.baseItems).toStrictEqual([reasoning, call, message]);
    expect(saved.items[1]).toHaveProperty('parsed_arguments', null);
    expect(saved.items[2]).toHaveProperty('content.0.parsed', { value: 1 });
  });

  it('never persists ephemeral request items into canonical provider state', () => {
    const transport = client() as any;
    const prepared = transport.prepareInput([
      { id: 'user-1', role: 'user', content: 'Work' },
      { id: 'volatile', role: 'system', content: 'Current time: now', metadata: { ephemeral: true } },
    ], undefined);
    expect(prepared.input).toHaveLength(2);

    const result = transport.toResult({ output: [], output_text: '', usage: {} }, prepared);
    expect(result.providerState.items).toHaveLength(1);
    expect(JSON.stringify(result.providerState.items)).not.toContain('Current time');
  });

  it('answers each tool call once, persisting ephemeral results and skipping later stand-ins', () => {
    const transport = client() as any;
    const call = { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } };
    const turn: Message[] = [
      { id: 'user-1', role: 'user', content: 'Work' },
      { id: 'assistant-1', role: 'assistant', content: '', tool_calls: [call as any] },
      { id: 'result-1', role: 'tool', tool_call_id: 'call-1', content: 'big file', metadata: { ephemeral: true } },
    ];
    const prepared = transport.prepareInput(turn, undefined);
    const outputs = prepared.persistentInput.filter((item: any) => item.type === 'function_call_output');
    expect(outputs).toHaveLength(1);
    expect(JSON.stringify(outputs)).not.toContain('big file');
    expect(JSON.stringify(prepared.persistentInput)).not.toContain('big file');
    expect(JSON.stringify(prepared.input)).toContain('[Full output of tool call call-1]\\nbig file');
    expect(prepared.coveredMessageIds).toContain('result-1');
    const result = transport.toResult({ output: [], output_text: '', usage: {} }, prepared);
    expect(JSON.stringify(result.providerState.items)).not.toContain('big file');
    expect(JSON.stringify(result.providerState.items)).toContain('call-1');

    const next = transport.prepareInput([
      ...turn.slice(0, 2),
      // A receipt under a new id and a synthesized stand-in for the same call.
      { id: 'receipt-1', role: 'tool', tool_call_id: 'call-1', content: '[removed]' },
      { role: 'tool', tool_call_id: 'call-1', content: 'interrupted' },
    ], result.providerState);
    expect(next.persistentInput).toEqual([]);
    expect(next.input.filter((item: any) => item.type === 'function_call_output')).toHaveLength(1);
  });

  it('prunes only before the latest same-stream compaction item', () => {
    const transport = client() as any;
    const prepared = {
      input: [],
      baseItems: [{ type: 'message', role: 'user', content: 'old' }],
      persistentInput: [],
      coveredMessageIds: ['old'],
    };
    const compaction = { type: 'compaction', encrypted_content: 'opaque' };
    const after = { type: 'message', role: 'assistant', content: 'new' };
    const result = transport.toResult({ output: [compaction, after], output_text: 'new', usage: {} }, prepared);

    expect(result.nativeCompaction).toBe(true);
    expect(result.providerState.items).toEqual([compaction, after]);
  });

  it('omits temperature for reasoning models and omits reasoning controls for conventional models', () => {
    const reasoning = client('gpt-5.4') as any;
    const conventional = client('gpt-4.1') as any;
    const options = { signal: new AbortController().signal };
    const prepared = { input: [], baseItems: [], persistentInput: [], coveredMessageIds: [] };

    expect(reasoning.payload(prepared, options)).not.toHaveProperty('temperature');
    expect(reasoning.payload(prepared, options)).toHaveProperty('reasoning.effort', 'low');
    expect(conventional.payload(prepared, options)).toHaveProperty('temperature', 0.3);
    expect(conventional.payload(prepared, options)).not.toHaveProperty('reasoning');
  });

  it('preserves the provider temperature default when no override is configured', () => {
    const conventional = new OpenAIResponsesClient({
      endpoint: 'https://api.openai.com',
      modelName: 'gpt-4.1',
      contextSize: 32_000,
      maxTokens: 4_000,
      apiKey: 'test-key',
    }) as any;
    const prepared = { input: [], baseItems: [], persistentInput: [], coveredMessageIds: [] };
    expect(conventional.payload(prepared, { signal: new AbortController().signal }))
      .not.toHaveProperty('temperature');
  });

  it('retries explicit image rejection without mutating stored messages', async () => {
    const transport = client() as any;
    const create = vi.fn()
      .mockRejectedValueOnce({ status: 400, message: 'model does not support image input' })
      .mockResolvedValueOnce({ output: [], output_text: 'recovered', usage: {} });
    transport.client.responses.create = create;
    const messages: Message[] = [{
      role: 'user',
      content: 'Inspect this',
      images: ['data:image/png;base64,aW1hZ2U='],
    }];

    const result = await transport.send(messages, {
      stream: false,
      signal: new AbortController().signal,
    });

    expect(result.content).toBe('recovered');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]![0].input[0].content[1].type).toBe('input_image');
    expect(create.mock.calls[1]![0].input[0].content).toContain('does not support image input');
    expect(messages[0]?.images).toEqual(['data:image/png;base64,aW1hZ2U=']);
  });
});

describe('OpenAI Responses cost', () => {
  const price = { input: 2, output: 8, cacheRead: 0.2, cacheWrite5m: 2, cacheWrite1h: 2 };
  const response = (service_tier: string) => ({
    id: 'r', status: 'completed', service_tier, output: [], output_text: 'ok',
    usage: { input_tokens: 1_000_000, output_tokens: 0, input_tokens_details: { cached_tokens: 500_000 } },
  });
  afterEach(() => setDownloadedPrices(undefined));

  it.each([['default', 1.1], ['priority', undefined]])('reports list-price cost for the %s tier', async (tier, expected) => {
    setDownloadedPrices({ anthropic: {}, 'openai-responses': { 'gpt-next': { base: price, tiers: [] } } });
    const stream = new ActivityStream();
    const usage = vi.fn();
    stream.subscribe(ActivityEventType.MODEL_USAGE, event => usage(event.data));
    const client = new OpenAIResponsesClient({
      endpoint: 'https://api.openai.com', modelName: 'gpt-next', maxTokens: 64, contextSize: 16_384, apiKey: 'k', activityStream: stream,
    });
    vi.spyOn(client as any, 'client', 'get').mockReturnValue({ responses: { create: async () => response(tier) } });
    const result = await client.send([{ role: 'user', content: 'hi' }], { signal: new AbortController().signal });
    expect(result.usage?.costUsd).toBe(expected);
    expect(usage.mock.calls[0]![0].costUsd).toBe(expected);
  });
});
