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
  it('keeps explicit writes before volatile reminders across stateless tool turns', async () => {
    const http = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', http);
    try {
      const transport = client('gpt-6.3-astra');
      const messages: Message[] = [
        { id: 'sys', role: 'system', content: 'Stable guidance' },
        { id: 'user', role: 'user', content: 'Go' },
      ];
      const options = { stream: false, signal: new AbortController().signal };
      let state;
      const requests = [];
      for (let i = 0; i < 3; i++) {
        const call = { type: 'function_call', call_id: 'call-' + i, name: 'read', arguments: '{}' };
        http.mockResolvedValueOnce(Response.json({ object: 'response', output: [call] }));
        const reply = await transport.send([
          ...messages,
          { role: 'system', content: 'Reminder ' + i, metadata: { ephemeral: true } },
        ], { ...options, providerState: state });
        requests.push(JSON.parse(String(http.mock.calls[i]![1]?.body)));
        state = JSON.parse(JSON.stringify(reply.providerState));
        expect(JSON.stringify(state)).not.toMatch(/Reminder|prompt_cache|Stable guidance/);
        messages.push(
          { id: 'assistant-' + i, role: 'assistant', content: '', tool_calls: reply.tool_calls },
          { id: 'result-' + i, role: 'tool', tool_call_id: call.call_id, content: 'Result ' + i },
        );
      }
      const mark = { mode: 'explicit' };
      for (const [i, body] of requests.entries()) {
        expect(body.prompt_cache_options).toEqual(mark);
        expect(body).not.toHaveProperty('instructions');
        expect(body.input[0]).toMatchObject({ role: 'developer', content: [
          { type: 'input_text', text: 'Stable guidance', prompt_cache_breakpoint: mark },
        ] });
        expect(body.input.at(-1)).toEqual({ type: 'message', role: 'user', content: 'Reminder ' + i });
      }
      expect(requests[0].input[1].content[0].prompt_cache_breakpoint).toEqual(mark);
      expect(requests[1].input.slice(0, 2)).toEqual(requests[0].input.slice(0, 2));
      expect(requests[2].input[1].content[0]).not.toHaveProperty('prompt_cache_breakpoint');
      expect(requests[2].input[3]).toEqual(requests[1].input[3]);
      for (const i of [0, 1]) {
        expect(requests[2].input[3 + 2 * i].output).toEqual([
          { type: 'input_text', text: 'Result ' + i, prompt_cache_breakpoint: mark },
        ]);
      }
      http.mockResolvedValueOnce(Response.json({ input_tokens: 100 }));
      await transport.countInput(messages, { ...options, providerState: state });
      const count = JSON.parse(String(http.mock.calls[3]![1]?.body));
      expect(count.input[0].role).toBe('developer');
      expect(JSON.stringify(count)).not.toContain('prompt_cache');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['gpt-5.4', 'gpt-5.6', 'gpt-6-astra', 'gpt-6.2-sol'])('gates cache features for %s', model => {
    const body = client(model).previewRequest([
      { role: 'system', content: 'Stable' }, { role: 'user', content: 'Hello' },
    ], { signal: new AbortController().signal }).payload as any;
    expect(body.instructions).toBe(model === 'gpt-6.2-sol' ? undefined : 'Stable');
    expect(body.prompt_cache_options?.mode).toBe(model === 'gpt-5.4' ? undefined : 'explicit');
  });

  it('caches the review policy and human directions without writing the changing operation', async () => {
    const { createPermissionReviewRequest } = await import('../../security/PermissionReviewRequest.js');
    const transport = client('gpt-6.3-astra');
    const requests = ['npm test', 'npm run lint'].map(command => {
      const messages = createPermissionReviewRequest('Check project', 'bash', { command }, transport.capabilities)!;
      return transport.previewRequest(messages, { signal: new AbortController().signal }).payload as any;
    });
    expect(requests[0].input.slice(0, 2)).toEqual(requests[1].input.slice(0, 2));
    for (const request of requests) {
      expect(request.input[1].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
      expect(JSON.parse(request.input[2].content).operation.command).toMatch(/^npm /);
    }
  });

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

  it('replays a resumed checkpoint without reporting it again until a new one arrives', () => {
    const transport = client() as any;
    const old = { type: 'compaction', encrypted_content: 'old' };
    const next = { ...old, encrypted_content: 'next' };
    const reply = { type: 'message', role: 'assistant', content: 'answer' };
    let baseItems = [old];
    for (const __streamed of [false, true]) {
      const request = { role: 'user', content: 'continue' };
      const result = transport.toResult({ output: [reply], __streamed }, {
        baseItems, persistentInput: [request], coveredMessageIds: [],
      });
      expect(result.nativeCompaction).toBe(false);
      expect(result.providerState.items).toEqual([...baseItems, request, reply]);
      baseItems = structuredClone(result.providerState.items);
    }
    const result = transport.toResult({ output: [reply, next, reply], __streamed: true }, {
      baseItems, persistentInput: [], coveredMessageIds: [],
    });
    expect(result.nativeCompaction).toBe(true);
    expect(result.providerState.items).toEqual([next, reply]);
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
