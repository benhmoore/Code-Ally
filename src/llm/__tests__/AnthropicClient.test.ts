import { ActivityStream } from '../../services/ActivityStream.js';
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicClient } from '../AnthropicClient.js';
import { ActivityEventType, type Message } from '../../types/index.js';

type Wire = Record<string, any>;

const supported = { supported: true };
function modelInfo(overrides: Wire = {}, capabilities: Wire = {}): Wire {
  return {
    id: 'claude-sonnet-5-5',
    max_input_tokens: 1_000_000,
    max_tokens: 64_000,
    allowed_fallback_models: null,
    capabilities: {
      image_input: supported,
      thinking: { supported: true, types: { adaptive: supported } },
      effort: { supported: true, low: supported, medium: supported, high: supported, xhigh: supported, max: supported },
      context_management: { supported: true, compact_20260112: supported },
      compaction: { supported: true, summarize: supported },
      ...capabilities,
    },
    ...overrides,
  };
}

function reply(content: Wire[], extra: Wire = {}): Wire {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content,
    stop_reason: 'end_turn',
    stop_details: null,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, iterations: null },
    ...extra,
  };
}

function setup(info: Wire | Error = modelInfo(), config: Wire = {}) {
  const client = new AnthropicClient({
    endpoint: 'https://api.anthropic.com/v1/',
    modelName: 'claude-sonnet-5-5',
    contextSize: 1_000_000,
    maxTokens: 8_000,
    apiKey: 'test',
    ...config,
  } as any);
  const queue: Array<Wire | Error> = [];
  const handlers: Record<string, (chunk: string) => void> = {};
  const stream = vi.fn((_payload: Wire, _options: Wire) => {
    const next = queue.shift();
    const fake: Wire = {
      on: (event: string, handler: (chunk: string) => void) => { handlers[event] = handler; return fake; },
      finalMessage: () => next instanceof Error ? Promise.reject(next) : Promise.resolve(next),
    };
    return fake;
  });
  const retrieve = vi.fn(() => info instanceof Error ? Promise.reject(info) : Promise.resolve(info));
  const countTokens = vi.fn(async () => ({ input_tokens: 1234 }));
  (client as any)._client = { beta: { messages: { stream, countTokens }, models: { retrieve } } };
  return { client, queue, stream, retrieve, countTokens, handlers };
}

const signal = () => new AbortController().signal;
const base = { signal: signal() };
const fn = (name: string) => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object' as const, properties: {} } },
});
const strip = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v) => key === 'cache_control' ? undefined : v));

function markers(messages: Wire[]): string[] {
  const hits: string[] = [];
  messages.forEach((message, m) => message.content.forEach((block: Wire, b: number) => {
    if (block.cache_control) hits.push(`${m}.${b}:${block.type}`);
  }));
  return hits;
}

describe('AnthropicClient request shape', () => {
  it('never sends sampling parameters or forced tool choice, and omits unconfigured effort', async () => {
    const { client, queue, stream } = setup();
    queue.push(reply([{ type: 'text', text: 'ok' }]));
    await client.send([{ id: 'u', role: 'user', content: 'hi' }], {
      ...base,
      temperature: 0.7,
      functions: [fn('b'), fn('a')],
    });
    const payload = stream.mock.calls[0]![0];
    for (const key of ['temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty', 'stop_sequences']) {
      expect(payload).not.toHaveProperty(key);
    }
    expect(payload.tool_choice).toEqual({ type: 'auto' });
    expect(payload.tools.map((tool: Wire) => tool.name)).toEqual(['a', 'b']);
    expect(payload).not.toHaveProperty('output_config');
    expect(payload.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(payload.betas).toContain('thinking-binding-controls-2026-08-01');
  });

  it('uses the SDK with base URL normalized and retries disabled', () => {
    const client = new AnthropicClient({
      endpoint: 'https://example.test/v1/', modelName: 'm', contextSize: 1, maxTokens: 1, apiKey: 'k',
    }) as any;
    expect(client.client.baseURL).toBe('https://example.test');
    expect(client.client.maxRetries).toBe(0);
    expect(client.previewRequest([{ role: 'user', content: 'x' }], base).url)
      .toBe('https://example.test/v1/messages');
  });

  it('clamps effort to the profile and omits it when unsupported', async () => {
    const effortOf = async (effort: string, caps: Wire) => {
      const { client, queue, stream } = setup(modelInfo({}, caps), { reasoningEffort: effort });
      queue.push(reply([]));
      await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
      return stream.mock.calls[0]![0].output_config?.effort;
    };
    const effort = (levels: Record<string, Wire | null>) => ({
      effort: { supported: true, low: supported, medium: supported, high: supported, max: { supported: false }, xhigh: null, ...levels },
    });
    expect(await effortOf('max', effort({}))).toBe('high');
    expect(await effortOf('xhigh', effort({}))).toBe('high');
    expect(await effortOf('medium', effort({ low: { supported: false }, medium: { supported: false } }))).toBe('high');
    expect(await effortOf('low', effort({}))).toBe('low');
    expect(await effortOf('high', { effort: { supported: false } })).toBeUndefined();
    expect(await effortOf('bogus', effort({}))).toBeUndefined();
  });

  it('omits thinking and its beta when the model lacks adaptive thinking', async () => {
    const { client, queue, stream } = setup(modelInfo({}, { thinking: { supported: true, types: { adaptive: { supported: false } } } }));
    queue.push(reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    const payload = stream.mock.calls[0]![0];
    expect(payload).not.toHaveProperty('thinking');
    expect(payload.betas ?? []).not.toContain('thinking-binding-controls-2026-08-01');
  });

  it('isolates per-request effort from the main model setting', async () => {
    const { client, queue, stream } = setup(modelInfo(), { reasoningEffort: 'high' });
    queue.push(reply([]), reply([]));
    const messages = [{ role: 'user' as const, content: 'Test' }];
    await client.send(messages, { ...base, reasoningEffort: 'low' });
    await client.send(messages, base);
    expect(stream.mock.calls.map(([request]) => request.output_config.effort)).toEqual(['low', 'high']);
  });

  it('caps max_tokens at the model limit and honors dynamicMaxTokens and responseSchema', async () => {
    const { client, queue, stream } = setup(modelInfo(), { maxTokens: 200_000 });
    queue.push(reply([]), reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(stream.mock.calls[0]![0].max_tokens).toBe(64_000);
    await client.send([{ id: 'u', role: 'user', content: 'x' }], {
      ...base,
      dynamicMaxTokens: 1000,
      responseSchema: { name: 's', schema: { type: 'object' } },
    });
    const payload = stream.mock.calls[1]![0];
    expect(payload.max_tokens).toBe(1000);
    expect(payload.output_config.format).toEqual({ type: 'json_schema', schema: { type: 'object' } });
  });

  it('falls back to permissive defaults when discovery fails, without optional betas', async () => {
    const { client, queue, stream, retrieve } = setup(new Error('no models endpoint'));
    queue.push(reply([]), reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    const payload = stream.mock.calls[0]![0];
    expect(payload.thinking.type).toBe('adaptive');
    expect(payload).not.toHaveProperty('context_management');
    expect(payload).not.toHaveProperty('fallbacks');
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it('enables server-side fallbacks only when the profile lists fallback models', async () => {
    const { client, queue, stream } = setup(modelInfo({ allowed_fallback_models: ['claude-opus-5'] }));
    queue.push(reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    const payload = stream.mock.calls[0]![0];
    expect(payload.fallbacks).toBe('default');
    expect(payload.betas).toContain('server-side-fallback-2026-07-01');
  });

  it('requests threshold compaction when supported and the window is large enough', async () => {
    const { client, queue, stream } = setup(modelInfo(), { contextSize: 200_000 });
    queue.push(reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    const payload = stream.mock.calls[0]![0];
    expect(payload.context_management.edits[0]).toMatchObject({ type: 'compact_20260112', trigger: { type: 'input_tokens' } });
    expect(payload.context_management.edits[0].trigger.value).toBeGreaterThanOrEqual(50_000);
    expect(payload.betas).toContain('compact-2026-01-12');

    const small = setup(modelInfo(), { contextSize: 32_000 });
    small.queue.push(reply([]));
    await small.client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(small.stream.mock.calls[0]![0]).not.toHaveProperty('context_management');
  });

  it('reuses the human task while leaving each proposed operation outside the cache', async () => {
    const { client, queue, stream } = setup();
    const { createPermissionReviewRequest, reviewAction } = await import('../../security/PermissionReviewRequest.js');
    for (const command of ['npm test', 'npm run lint']) {
      queue.push(reply([{ type: 'text', text: '{"decision":"ask","reason":"The checks may publish results.","summary":"Run checks","effect":"unclear"}' }]));
      const request = createPermissionReviewRequest('Check project', 'bash', { command }, client.capabilities)!;
      expect(await reviewAction(client, request, signal(), new ActivityStream())).toMatchObject({ decision: 'ask' });
      const payload = stream.mock.calls.at(-1)![0];
      expect(markers(payload.messages)).toEqual(['0.0:text']);
      const [task, action] = payload.messages[0].content;
      expect(JSON.parse(task.text)).toEqual({ humanTask: 'Check project' });
      expect(JSON.parse(action.text)).toEqual({ tool: 'bash', operation: { command } });
    }
  });

  it('replays unchanged task context once and still sends new guidance and changed tasks', async () => {
    const { client, queue, stream } = setup();
    let providerState;
    const { createSystemReminder } = await import('../../utils/messageUtils.js');
    for (const [i, context] of ['Tasks A', 'Tasks A', 'Tasks A', 'Tasks B'].entries()) {
      const guidance = i === 2 ? 'Review results' : '';
      const reminder = createSystemReminder([context, guidance].filter(Boolean).join('\n\n'));
      reminder.metadata!.dynamicReminder = { context, guidance };
      queue.push(reply([{ type: 'text', text: 'ok' }]));
      const result = await client.send([{ role: 'user', content: 'next' }, reminder], { ...base, providerState });
      providerState = result.providerState;
    }
    const wire = JSON.stringify(stream.mock.calls.at(-1)![0].messages);
    expect(wire.match(/Tasks A/g)).toHaveLength(1);
    expect(wire.match(/Review results/g)).toHaveLength(1);
    expect(wire.match(/Tasks B/g)).toHaveLength(1);
  });

  it('places cache breakpoints on system end, previous input and request end', async () => {
    const { client, queue, stream } = setup();
    queue.push(reply([{ type: 'thinking', thinking: 's', signature: 'sig' }, { type: 'text', text: 'one' }]), reply([]));
    const first = await client.send([
      { id: 's', role: 'system', content: 'sys' },
      { id: 'u1', role: 'user', content: 'a' },
    ], base);
    await client.send([
      { id: 's', role: 'system', content: 'sys' },
      { id: 'u1', role: 'user', content: 'a' },
      { id: 'a1', role: 'assistant', content: 'one' },
      { id: 'u2', role: 'user', content: 'b' },
    ], { ...base, providerState: first.providerState });
    const second = stream.mock.calls[1]![0];
    expect(second.system.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    expect(markers(second.messages)).toEqual(['0.0:text', '2.0:text']);
    expect(JSON.stringify(first.providerState)).not.toContain('cache_control');
  });
});

describe('AnthropicClient append-only replay', () => {
  it('keeps every request a byte-for-byte extension of the previous one across a tool loop', async () => {
    const { client, queue, stream } = setup();
    const call = (id: string) => ({ type: 'tool_use', id, name: 'read', input: { path: id } });
    queue.push(
      reply([{ type: 'thinking', thinking: 'a', signature: 's1' }, call('t1'), call('t2')]),
      reply([{ type: 'thinking', thinking: 'b', signature: 's2' }, call('t3')]),
      reply([{ type: 'text', text: 'done' }]),
      reply([{ type: 'text', text: 'next' }]),
    );
    const system: Message = { id: 'sys', role: 'system', content: 'Rules' };
    const user: Message = { id: 'u1', role: 'user', content: 'Go' };
    const reminder = (n: number): Message => ({ id: `e${n}`, role: 'system', content: `reminder ${n}`, metadata: { ephemeral: true } });
    const tool = (id: string): Message => ({ id: `r-${id}`, role: 'tool', tool_call_id: id, name: 'read', content: `out ${id}` });
    const assistant = (id: string, ...ids: string[]): Message => ({
      id,
      role: 'assistant',
      content: '',
      tool_calls: ids.map(callId => ({ id: callId, type: 'function' as const, function: { name: 'read', arguments: { path: callId } } })),
    });

    const r1 = await client.send([system, user, reminder(1)], base);
    // Ally removed reminder 1 and edited nothing else it sent before.
    const r2 = await client.send(
      [system, user, assistant('a1', 't1', 't2'), tool('t1'), tool('t2'), reminder(2)],
      { ...base, providerState: r1.providerState },
    );
    // Reminders 1 and 2 are gone, and an older tool result was pruned locally.
    const r3 = await client.send(
      [system, user, assistant('a1', 't1', 't2'), { ...tool('t1'), content: '[pruned]' }, tool('t2'),
        assistant('a2', 't3'), tool('t3'), reminder(3)],
      { ...base, providerState: r2.providerState },
    );
    await client.send(
      [system, user, assistant('a1', 't1', 't2'), tool('t1'), tool('t2'), assistant('a2', 't3'), tool('t3'),
        { id: 'a3', role: 'assistant', content: 'done' }, { id: 'u2', role: 'user', content: 'next' }],
      { ...base, providerState: r3.providerState },
    );

    const sent = stream.mock.calls.map(c => strip(c[0].messages));
    const states = [r1, r2, r3].map(r => r.providerState!.kind === 'anthropic-messages' ? r.providerState!.messages : []);
    for (let i = 0; i < states.length; i++) {
      const previous = JSON.stringify(states[i]);
      const prefix = JSON.stringify(sent[i + 1].slice(0, states[i]!.length));
      expect(prefix).toBe(previous);
      // The persisted history of each state extends the one before it.
      if (i > 0) expect(JSON.stringify(states[i]!.slice(0, states[i - 1]!.length))).toBe(JSON.stringify(states[i - 1]));
    }
    // The converted reminder text stays in the stream even though Ally dropped it.
    expect(JSON.stringify(sent[3])).toContain('reminder 1');
    expect(JSON.stringify(sent[3])).toContain('reminder 2');
    // The pruned tool result never reaches the wire again.
    expect(JSON.stringify(sent[3])).not.toContain('[pruned]');
    expect(JSON.stringify(sent[3])).toContain('out t1');
    // Signed thinking is replayed exactly as received, ahead of its tool calls.
    expect(sent[1]![1]).toEqual({ role: 'assistant', content: [
      { type: 'thinking', thinking: 'a', signature: 's1' },
      { type: 'tool_use', id: 't1', name: 'read', input: { path: 't1' } },
      { type: 'tool_use', id: 't2', name: 'read', input: { path: 't2' } },
    ] });
    // Parallel results are one user message.
    expect(sent[1]![2]!.content.map((block: Wire) => block.type)).toEqual(['tool_result', 'tool_result', 'text']);
    expect(stream.mock.calls[3]![0].messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'next' }] });
  });

  it('ignores provider state of another kind', async () => {
    const { client, queue, stream } = setup();
    queue.push(reply([]));
    await client.send([{ id: 'u', role: 'user', content: 'Hi' }], {
      ...base,
      providerState: { kind: 'openai-responses', items: [{ type: 'message' }], coveredMessageIds: ['u'] },
    });
    expect(strip(stream.mock.calls[0]![0].messages)).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
  });

  it('sends images in user messages and inside tool results', async () => {
    const { client, queue, stream } = setup();
    queue.push(reply([]));
    await client.send([
      { id: 'u', role: 'user', content: 'See', images: ['iVBORw0KGgo='] },
      { id: 'a', role: 'assistant', content: '', tool_calls: [{ id: 't', type: 'function', function: { name: 'shot', arguments: {} } }] },
      { id: 'r', role: 'tool', tool_call_id: 't', content: 'ok', images: ['/9j/4AAQ'] },
    ], base);
    const messages = stream.mock.calls[0]![0].messages;
    expect(messages[0].content[1]).toMatchObject({ type: 'image', source: { media_type: 'image/png' } });
    expect(messages[2].content[0].content[1]).toMatchObject({ type: 'image', source: { media_type: 'image/jpeg' } });
  });

  it('retries without images after an explicit rejection, leaving stored messages intact', async () => {
    const { client, queue, stream } = setup();
    queue.push(Object.assign(new Error('model does not support image input'), { status: 400 }), reply([{ type: 'text', text: 'recovered' }]));
    const messages: Message[] = [{ id: 'u', role: 'user', content: 'See', images: ['iVBORw0KGgo='] }];
    const result = await client.send(messages, base);
    expect(result.content).toBe('recovered');
    expect(JSON.stringify(stream.mock.calls[0]![0].messages)).toContain('"image"');
    expect(JSON.stringify(stream.mock.calls[1]![0].messages)).not.toContain('"image"');
    expect(messages[0]!.images).toEqual(['iVBORw0KGgo=']);
  });

  it('rebuilds the stream from the conversation once when the provider rejects tool pairing', async () => {
    const { client, queue, stream } = setup();
    const rejection = 'messages.2.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_x. Each `tool_result` block must have a corresponding `tool_use` block in the previous message.';
    queue.push(
      // The API's error body, as the SDK receives it.
      new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: rejection } }, undefined, new Headers()),
      reply([{ type: 'text', text: 'recovered' }]),
    );
    const corrupt = [
      { role: 'user', content: [{ type: 'text', text: 'Go' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'orphan' }] },
    ];
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Go' },
      { id: 'a1', role: 'assistant', content: 'ok' },
      { id: 'u2', role: 'user', content: 'again' },
    ];
    const result = await client.send(messages, {
      ...base,
      providerState: { kind: 'anthropic-messages', messages: corrupt, coveredMessageIds: ['u1', 'a1'] },
    });
    expect(result.content).toBe('recovered');
    expect(stream).toHaveBeenCalledTimes(2);
    const rebuilt = JSON.stringify(stream.mock.calls[1]![0].messages);
    expect(rebuilt).not.toContain('orphan');
    expect(JSON.stringify(result.providerState)).not.toContain('orphan');
  });
});

describe('AnthropicClient responses', () => {
  it('extracts text, summarized thinking, tool calls, usage and cost', async () => {
    const { client, queue } = setup();
    queue.push(reply([
      { type: 'thinking', thinking: 'plan', signature: 's' },
      { type: 'text', text: 'Hello' },
      { type: 'tool_use', id: 't1', name: 'read', input: { path: 'x' } },
    ], { stop_reason: 'tool_use' }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result).toMatchObject({
      content: 'Hello',
      thinking: 'plan',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'read', arguments: { path: 'x' } } }],
      nativeCompaction: false,
      usage: { promptTokens: 160, completionTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 },
    });
    expect(result.usage?.costUsd).toBeCloseTo((100 * 2 + 20 * 10 + 50 * 0.1 + 10 * 2.5) / 1e6, 10);
    expect(result.providerState).toMatchObject({
      kind: 'anthropic-messages',
      pendingAssistant: { content: 'Hello', toolCallIds: ['t1'] },
    });
  });

  it('maps length-like stop reasons and omits cost for unknown models', async () => {
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'cut' }], { stop_reason: 'model_context_window_exceeded', model: 'proxy-model' }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result.finishReason).toBe('length');
    expect(result.usage).not.toHaveProperty('costUsd');
  });

  it('drops a tool call cut off by the output limit so no tool_use is left unanswered', async () => {
    const { client, queue } = setup();
    queue.push(reply([
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 'done', name: 'read', input: { path: 'a' } },
      { type: 'tool_use', id: 'cut', name: 'write', input: {} },
    ], { stop_reason: 'max_tokens' }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result.finishReason).toBe('length');
    expect(result.tool_calls?.map(call => call.id)).toEqual(['done']);
    const state = result.providerState as Wire;
    expect(state.messages.at(-1).content.map((block: Wire) => block.type)).toEqual(['thinking', 'tool_use']);
    expect(state.pendingAssistant.toolCallIds).toEqual(['done']);
  });

  it('discards a refused turn without persisting provider state', async () => {
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'partial' }], {
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'cyber', explanation: null },
    }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result).toMatchObject({ content: '', finishReason: 'refusal', error: true });
    expect(result.error_message).toContain('cyber');
    expect(result.error_message).toMatch(/rephras/i);
    expect(result.providerState).toBeUndefined();
    expect(result.tool_calls).toBeUndefined();
  });

  it('sums every iteration for cost but only conversation iterations for prompt tokens', async () => {
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'x' }], {
      usage: {
        input_tokens: 100, output_tokens: 10,
        iterations: [
          { type: 'compaction', input_tokens: 5000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: 'message', input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      },
    }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result.usage).toMatchObject({ promptTokens: 100, completionTokens: 10 });
    expect(result.usage?.costUsd).toBeCloseTo((5100 * 2 + 1010 * 10) / 1e6, 10);
  });

  it('resets the stream on threshold compaction and flags it', async () => {
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'one' }]));
    const first = await client.send([{ id: 'u1', role: 'user', content: 'a' }], base);
    queue.push(reply([
      { type: 'compaction', content: 'summary', encrypted_content: 'enc', signature: 'sig' },
      { type: 'text', text: 'two' },
    ]));
    const second = await client.send([
      { id: 'u1', role: 'user', content: 'a' },
      { id: 'a1', role: 'assistant', content: 'one' },
      { id: 'u2', role: 'user', content: 'b' },
    ], { ...base, providerState: first.providerState });
    expect(second.nativeCompaction).toBe(true);
    expect(second.providerState).toMatchObject({
      kind: 'anthropic-messages',
      messages: [{ role: 'assistant', content: [{ type: 'compaction', encrypted_content: 'enc' }, { type: 'text', text: 'two' }] }],
    });
    expect((second.providerState as any).messages).toHaveLength(1);
  });

  it('persists a fallback response without the refused attempt and executes only later tool calls', async () => {
    const { client, queue } = setup();
    queue.push(reply([
      { type: 'thinking', thinking: 'old', signature: 'x' },
      { type: 'tool_use', id: 'old', name: 'read', input: {} },
      { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
      { type: 'tool_use', id: 'new', name: 'read', input: {} },
    ], { stop_reason: 'tool_use' }));
    const result = await client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(result.tool_calls?.map(call => call.id)).toEqual(['new']);
    expect((result.providerState as any).messages.at(-1).content.map((b: Wire) => b.type)).toEqual(['fallback', 'tool_use']);
  });

  it('logs prefix mismatches without failing the turn', async () => {
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'ok' }], {
      input_transformations: [
        { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' },
        { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'model_binding_mismatch' },
        { type: 'something_new', path: 'x', reason: 'y' },
      ],
    }));
    await expect(client.send([{ id: 'u', role: 'user', content: 'x' }], base)).resolves.toMatchObject({ content: 'ok' });
  });
});

describe('AnthropicClient activity', () => {
  it('streams text and thinking chunks only when streaming, and honors suppressThinking', async () => {
    const events: Wire[] = [];
    const activityStream = { emit: (event: Wire) => events.push(event) };
    const { client, queue, handlers } = setup();
    queue.push(reply([{ type: 'text', text: 'hi' }]));
    const pending = client.send([{ id: 'u', role: 'user', content: 'x' }], { ...base, stream: true, activityStream });
    await vi.waitFor(() => expect(handlers.text).toBeDefined());
    handlers.text!('hi');
    handlers.thinking!('hmm');
    const result = await pending;
    expect(events.filter(e => e.type === ActivityEventType.ASSISTANT_CHUNK)).toHaveLength(1);
    expect(events.filter(e => e.type === ActivityEventType.THOUGHT_CHUNK)).toHaveLength(1);
    expect(result._content_was_streamed).toBe(true);

    const quiet = setup();
    quiet.queue.push(reply([]));
    await quiet.client.send([{ id: 'u', role: 'user', content: 'x' }], { ...base, stream: true, suppressThinking: true });
    expect(quiet.handlers.thinking).toBeUndefined();

    const silent = setup();
    silent.queue.push(reply([]));
    await silent.client.send([{ id: 'u', role: 'user', content: 'x' }], base);
    expect(silent.handlers.text).toBeUndefined();
  });

  it('emits one MODEL_USAGE event per billed request, even when thinking is suppressed', async () => {
    const events: Wire[] = [];
    const activityStream = { emit: (event: Wire) => events.push(event) };
    const { client, queue } = setup();
    queue.push(reply([{ type: 'text', text: 'x' }]));
    await client.send([{ id: 'u', role: 'user', content: 'x' }], {
      ...base, suppressThinking: true, activityStream, parentId: 'parent',
    });
    const usage = events.filter(e => e.type === ActivityEventType.MODEL_USAGE);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ parentId: 'parent', data: {
      provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: 160, outputTokens: 20,
      cacheReadTokens: 50, cacheWriteTokens: 10,
    } });
    expect(usage[0]!.data.costUsd).toBeGreaterThan(0);
    expect(usage[0]!.data.cacheSavingsUsd).toBeGreaterThan(0);
  });

  it('retries transient failures and surfaces a retry boundary event', async () => {
    const events: Wire[] = [];
    const activityStream = { emit: (event: Wire) => events.push(event) };
    const { client, queue, stream } = setup();
    vi.useFakeTimers();
    try {
      queue.push(Object.assign(new Error('Overloaded'), { status: 529 }), reply([{ type: 'text', text: 'ok' }]));
      const pending = client.send([{ id: 'u', role: 'user', content: 'x' }], { ...base, activityStream });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(pending).resolves.toMatchObject({ content: 'ok' });
    } finally {
      vi.useRealTimers();
    }
    expect(stream).toHaveBeenCalledTimes(2);
    expect(events.some(e => e.type === ActivityEventType.MODEL_STREAM_RESET)).toBe(true);
  });

  it('stops on a billing refusal inside an Anthropic stream', async () => {
    const ctx = setup();
    ctx.queue.push(Object.assign(new Error('Account error'), { type: 'billing_error' }));
    await expect(ctx.client.send([{ role: 'user', content: 'x' }], base)).rejects.toMatchObject({
      name: 'ModelRequestError', message: expect.stringContaining('billing and payment details'),
    });
    expect(ctx.stream).toHaveBeenCalledOnce();
  });

  it('reports an abort as an interruption and explains a credit-balance error without retrying', async () => {
    const controller = new AbortController();
    const aborted = setup();
    aborted.queue.push(new Anthropic.APIUserAbortError());
    controller.abort();
    await expect(aborted.client.send([{ id: 'u', role: 'user', content: 'x' }], { signal: controller.signal }))
      .resolves.toMatchObject({ interrupted: true });

    const credit = setup();
    const error = Object.assign(new Error('400 Your credit balance is too low to access the Anthropic API'), { status: 400 });
    credit.queue.push(error);
    await expect(credit.client.send([{ id: 'u', role: 'user', content: 'x' }], base)).rejects.toMatchObject({
      name: 'ModelRequestError', cause: error, message: expect.stringContaining('Add credits to the account'),
    });
    expect(credit.stream).toHaveBeenCalledTimes(1);
  });
});

describe('AnthropicClient auxiliary surface', () => {
  const history = (): Message[] => [
    { id: 'u1', role: 'user', content: 'a' },
    { id: 'a1', role: 'assistant', content: 'one' },
    { id: 'u2', role: 'user', content: 'b' },
    { id: 'e1', role: 'system', content: 'volatile', metadata: { ephemeral: true } },
  ];

  async function seeded(content: Wire[] = [{ type: 'text', text: 'one' }]) {
    const ctx = setup();
    ctx.queue.push(reply(content));
    const first = await ctx.client.send([{ id: 'u1', role: 'user', content: 'a' }], base);
    return { ...ctx, state: first.providerState! };
  }

  it('builds on-demand compaction state from durable history only', async () => {
    const { client, queue, stream, state } = await seeded();
    queue.push(reply([{ type: 'compaction', content: 'sum', encrypted_content: 'enc', signature: 'sg' }], { stop_reason: 'compaction' }));
    const result = await client.compactProviderState(history(), { ...base, providerState: state, functions: [fn('read')] });
    const payload = stream.mock.calls[1]![0];
    expect(payload.compaction).toEqual({ type: 'summarize' });
    expect(payload).not.toHaveProperty('context_management');
    expect(payload).not.toHaveProperty('output_config.format');
    expect(payload.betas).toContain('compact-2026-09-04');
    expect(JSON.stringify(payload.messages)).not.toContain('volatile');
    expect(payload.tools).toHaveLength(1);
    expect(result).toEqual({
      kind: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'assistant', content: [{ type: 'compaction', content: 'sum', encrypted_content: 'enc', signature: 'sg' }] }],
      coveredMessageIds: ['u1', 'a1', 'u2'],
      betas: ['compact-2026-09-04'],
    });
  });

  it('carries recorded betas into later requests', async () => {
    const { client, queue, stream, state } = await seeded();
    queue.push(reply([{ type: 'compaction', content: 'sum', encrypted_content: 'enc' }]));
    const compacted = await client.compactProviderState(history(), { ...base, providerState: state });
    queue.push(reply([]));
    await client.send([{ id: 'u3', role: 'user', content: 'c' }], { ...base, providerState: compacted! });
    expect(stream.mock.calls[2]![0].betas).toContain('compact-2026-09-04');
  });

  it('refuses compaction mid tool round, for unsupported models, and without a block', async () => {
    const midRound = await seeded([{ type: 'tool_use', id: 't1', name: 'read', input: {} }]);
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'a' },
      { id: 'a1', role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read', arguments: {} } }] },
    ];
    expect(await midRound.client.compactProviderState(messages, { ...base, providerState: midRound.state })).toBeNull();
    expect(midRound.stream).toHaveBeenCalledTimes(1);

    const unsupported = setup(modelInfo({}, { compaction: { supported: false, summarize: { supported: false } } }));
    expect(await unsupported.client.compactProviderState([{ id: 'u', role: 'user', content: 'x' }], base)).toBeNull();
    expect(unsupported.stream).not.toHaveBeenCalled();

    const empty = await seeded();
    empty.queue.push(reply([{ type: 'text', text: 'no block' }]));
    expect(await empty.client.compactProviderState(history(), { ...base, providerState: empty.state })).toBeNull();
  });

  it('omits the threshold edit once the stream starts from a signed compaction block', async () => {
    const { client, queue, stream, state } = await seeded();
    queue.push(reply([{ type: 'compaction', content: 'sum', signature: 'sg' }], { stop_reason: 'compaction' }));
    const compacted = await client.compactProviderState(history(), { ...base, providerState: state });
    queue.push(reply([{ type: 'text', text: 'ok' }]));
    await client.send([{ id: 'u3', role: 'user', content: 'c' }], { ...base, providerState: compacted! });
    expect(stream.mock.calls[0]![0]).toHaveProperty('context_management');
    expect(stream.mock.calls[2]![0]).not.toHaveProperty('context_management');
    expect(stream.mock.calls[2]![0].betas).not.toContain('compact-2026-01-12');
  });

  it('infers on-demand compaction from threshold support when the Models API omits it', async () => {
    const inferred = setup(modelInfo({}, { compaction: undefined }));
    inferred.queue.push(reply([{ type: 'compaction', content: 'sum', signature: 'sg' }], { stop_reason: 'compaction' }));
    expect(await inferred.client.compactProviderState([{ id: 'u', role: 'user', content: 'x' }], base)).not.toBeNull();

    const neither = setup(modelInfo({}, {
      compaction: undefined,
      context_management: { supported: false, compact_20260112: { supported: false } },
    }));
    expect(await neither.client.compactProviderState([{ id: 'u', role: 'user', content: 'x' }], base)).toBeNull();
    expect(neither.stream).not.toHaveBeenCalled();
  });

  it('remembers an API rejection of inferred on-demand compaction', async () => {
    const { client, queue, stream } = setup(modelInfo({}, { compaction: undefined }));
    queue.push(new Anthropic.BadRequestError(400, { type: 'error' }, 'compaction is not supported for this model', new Headers()));
    const messages: Message[] = [{ id: 'u', role: 'user', content: 'x' }];
    expect(await client.compactProviderState(messages, base)).toBeNull();
    expect(await client.compactProviderState(messages, base)).toBeNull();
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('emits usage for compaction requests', async () => {
    const events: Wire[] = [];
    const { client, queue, state } = await seeded();
    queue.push(reply([{ type: 'compaction', content: 'sum', encrypted_content: 'enc' }]));
    await client.compactProviderState(history(), { ...base, providerState: state, activityStream: { emit: (e: Wire) => events.push(e) } });
    expect(events.filter(e => e.type === ActivityEventType.MODEL_USAGE)).toHaveLength(1);
  });

  it('counts input tokens without sampling, output limits or cache markers', async () => {
    const { client, countTokens } = setup();
    const count = await client.countInput([
      { id: 's', role: 'system', content: 'sys' },
      { id: 'u', role: 'user', content: 'x' },
    ], { ...base, functions: [fn('read')] });
    expect(count).toBe(1234);
    const params = (countTokens.mock.calls[0] as unknown as [Wire])[0];
    expect(params.system).toEqual([{ type: 'text', text: 'sys' }]);
    expect(params.tools).toHaveLength(1);
    expect(params.thinking.type).toBe('adaptive');
    for (const key of ['max_tokens', 'stream', 'fallbacks', 'context_management', 'temperature']) {
      expect(params).not.toHaveProperty(key);
    }
    expect(JSON.stringify(params)).not.toContain('cache_control');
  });

  it('previews the exact request payload', async () => {
    const { client, queue, stream } = setup();
    queue.push(reply([]));
    const messages: Message[] = [{ id: 'u', role: 'user', content: 'x' }];
    await client.send(messages, base);
    const preview = client.previewRequest(messages, base);
    expect(preview.provider).toBe('anthropic');
    expect(preview.payload).toEqual({ ...stream.mock.calls[0]![0], stream: true });
  });

  it('declares native capabilities', () => {
    expect(setup().client.capabilities).toEqual({
      nativeCompaction: true,
      exactInputTokens: true,
      opaqueReasoningReplay: true,
      stablePromptPrefix: true,
      uncachedUserTail: true,
      promptCacheTtlMs: 300_000,
    });
    expect(setup().client.providerId).toBe('anthropic');
  });
});

describe('AnthropicClient prompt cache refresh', () => {
  const history: Message[] = [
    { id: 'u1', role: 'user', content: 'hello' },
    { id: 'a1', role: 'assistant', content: 'hi' },
    { id: 'u2', role: 'user', content: 'again' },
  ];
  const withCreate = (info: Wire = modelInfo(), create = vi.fn(async (_payload: Wire) => reply([], { stop_reason: 'max_tokens' }))) => {
    const ctx = setup(info);
    (ctx.client as any)._client.beta.messages.create = create;
    return { ...ctx, create };
  };
  const reasoning = { reasoningEffort: 'high' };

  it('sends the send payload unchanged except max_tokens and streaming', async () => {
    const { client, queue, stream, create } = withCreate(modelInfo({ allowed_fallback_models: ['claude-opus-5'] }));
    (client as any)._reasoningEffort = reasoning.reasoningEffort;
    queue.push(reply([{ type: 'text', text: 'ok' }]));
    const options = { ...base, functions: [fn('b'), fn('a')], dynamicMaxTokens: 1234 };
    await client.send(history, options);
    const sent = stream.mock.calls[0]![0];
    expect(sent.context_management).toBeDefined();
    expect(sent.fallbacks).toBe('default');

    await client.refreshPromptCache(history, options);
    const refresh = create.mock.calls[0]![0];
    expect(refresh.max_tokens).toBe(0);
    expect(refresh.stream).toBe(false);
    // context_management renders into the prompt; dropping it would miss the entry.
    expect(refresh.context_management).toEqual(sent.context_management);
    expect(refresh.fallbacks).toBe('default');
    const { max_tokens: _a, stream: _b, ...rest } = refresh;
    const { max_tokens: _c, ...expected } = sent;
    expect(rest).toEqual(expected);
    expect(refresh.output_config).toEqual({ effort: 'high' });
    expect(refresh.thinking).toEqual(sent.thinking);
    expect(refresh.betas).toEqual(sent.betas);
    expect(refresh.tools).toEqual(sent.tools);
  });

  it('reuses the provider state it is given without altering it, and drops the response schema', async () => {
    const { client, queue, stream, create } = withCreate();
    queue.push(reply([{ type: 'text', text: 'ok' }]));
    const first = await client.send(history.slice(0, 1), base);
    const providerState = first.providerState!;
    const frozen = JSON.stringify(providerState);
    const options = { ...base, providerState, responseSchema: { name: 's', schema: { type: 'object' } } };
    await client.refreshPromptCache(history, options);
    const refresh = create.mock.calls[0]![0];
    expect(refresh.messages[0].content[0]).toMatchObject({ type: 'text', text: 'hello' });
    expect(refresh.output_config?.format).toBeUndefined();
    expect(JSON.stringify(providerState)).toBe(frozen);
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('refreshes only the cached receipt and stops after a miss', async () => {
    const { client, create } = withCreate(modelInfo(), vi.fn(async () => reply([], {
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 1024 },
    })));
    const messages: Message[] = [
      { role: 'user', content: 'Read' },
      { role: 'assistant', content: '', tool_calls: [{ type: 'function', id: 't', function: { name: 'read', arguments: {} } }] },
      { role: 'tool', tool_call_id: 't', content: 'secret temporary output', metadata: { ephemeral: true } },
    ];
    expect(await client.refreshPromptCache(messages, base)).toBe(false);
    const payload = create.mock.calls[0]![0];
    expect(markers(payload.messages)).toContain('2.0:tool_result');
    expect(JSON.stringify(payload.messages)).not.toContain('secret temporary output');
  });

  it('emits MODEL_USAGE for the refresh and passes the abort signal', async () => {
    const events: Wire[] = [];
    const { client, create } = withCreate();
    const controller = new AbortController();
    await client.refreshPromptCache(history, { signal: controller.signal, activityStream: { emit: (e: Wire) => events.push(e) } as any });
    expect(events.filter(e => e.type === ActivityEventType.MODEL_USAGE)).toHaveLength(1);
    const usage = events.find(e => e.type === ActivityEventType.MODEL_USAGE)!.data;
    expect(usage.cacheRefreshCostUsd).toBeGreaterThan(0);
    expect(usage.cacheRefreshCostUsd).toBe(usage.costUsd);
    expect(usage.cacheSavingsUsd).toBe(-usage.costUsd);
    expect((create.mock.calls[0] as any[])[1].signal).toBe(controller.signal);
  });

  it('swallows failures, and stops retrying a model whose API rejects max_tokens 0', async () => {
    const create = vi.fn(async () => { throw new Anthropic.BadRequestError(400, { type: 'error' }, 'bad', new Headers()); });
    const { client } = withCreate(modelInfo(), create);
    await expect(client.refreshPromptCache(history, base)).resolves.toBe(false);
    await client.refreshPromptCache(history, base);
    expect(create).toHaveBeenCalledTimes(1);

    const transient = withCreate(modelInfo(), vi.fn(async () => { throw new Error('network'); }));
    await expect(transient.client.refreshPromptCache(history, base)).resolves.toBe(false);
    await transient.client.refreshPromptCache(history, base);
    expect(transient.create).toHaveBeenCalledTimes(2);
  });

  it('declares the cache TTL the keeper schedules against', () => {
    expect(setup().client.capabilities.promptCacheTtlMs).toBe(300_000);
  });
});
