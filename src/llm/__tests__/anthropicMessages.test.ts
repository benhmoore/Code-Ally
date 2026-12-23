import { describe, expect, it } from 'vitest';
import type { Message } from '../../types/index.js';
import type { ProviderCheckpointState } from '../../agent/compaction/types.js';
import {
  endsWithUnansweredToolUse,
  extractResponse,
  imageBlock,
  isToolPairingRejection,
  persistableContent,
  prepareConversation,
  requestMessages,
  toolDefinitions,
  withCacheBreakpoints,
  type WireMessage,
} from '../anthropicMessages.js';
import { attachDeferredResults, deferredResultContent } from '../../agent/deferredResults.js';
import { persistentMessage } from '../../utils/messagePersistence.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUg==';
const JPEG = '/9j/4AAQSkZJRgABAQ==';
const GIF = 'R0lGODlhAQABAIAAAAAAAP==';
const WEBP = 'UklGRiQAAABXRUJQVlA4IBgAAAA=';

const prepare = (messages: Message[], state?: ProviderCheckpointState, includeEphemeral = true) =>
  prepareConversation(messages, state, { includeEphemeral });

const state = (overrides: Partial<Extract<ProviderCheckpointState, { kind: 'anthropic-messages' }>> = {}): ProviderCheckpointState => ({
  kind: 'anthropic-messages',
  messages: [],
  coveredMessageIds: [],
  ...overrides,
});

describe('prepareConversation', () => {
  it('resumes a closed permission request after a discarded assistant draft without rewriting the prefix', () => {
    const history: Message[] = [
      { id: 'receipt', role: 'tool', tool_call_id: 'a', name: 'bash', content: 'Waiting',
        metadata: { tool_result: { a: { error_type: 'permission_pending' } } } },
      { id: 'completed', role: 'user', content: deferredResultContent('bash', 'a', 'Actual output'),
        metadata: { backgroundTaskResult: true, tool_status: { a: 'success' } } },
    ];
    const prefix = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Waiting' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Waiting for approval' }] },
    ];
    const checkpoint = state({ messages: structuredClone(prefix), coveredMessageIds: ['receipt'],
      pendingAssistant: { content: 'Waiting for approval', toolCallIds: [] } });
    const prepared = prepareConversation(attachDeferredResults(history, checkpoint), checkpoint, { includeEphemeral: true });
    const wire = requestMessages(prepared);
    expect(wire.slice(0, -1)).toEqual(prefix);
    expect(wire.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: history[1]!.content }] });
    const next = state({ messages: wire, coveredMessageIds: prepared.coveredMessageIds });
    expect(prepareConversation(attachDeferredResults(history, next), next, { includeEphemeral: true }).appended).toEqual([]);
    expect(attachDeferredResults(history, { kind: 'openai-responses', items: [], coveredMessageIds: ['receipt'] })).toEqual(history);
    for (const fresh of [state(), { kind: 'chat' } as const]) {
      expect(attachDeferredResults(history, fresh)).toMatchObject([
        { role: 'tool', tool_call_id: 'a', content: 'Actual output' },
      ]);
    }
  });

  it('lifts leading durable system messages into system and sends later ones as user text', () => {
    const prepared = prepare([
      { id: 's1', role: 'system', content: 'Rules.' },
      { id: 's2', role: 'system', content: 'More rules.' },
      { id: 'u1', role: 'user', content: 'Hi' },
      { id: 's3', role: 'system', content: '<system-reminder>todo</system-reminder>', metadata: { persistent: true } },
    ]);
    expect(prepared.system).toEqual([{ type: 'text', text: 'Rules.\n\nMore rules.' }]);
    expect(prepared.appended).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'Hi' },
        { type: 'text', text: '\n\n<system-reminder>todo</system-reminder>' },
      ],
    }]);
  });

  it('converts assistant text and tool calls and skips Ally-authored error notices', () => {
    const prepared = prepare([
      { id: 'u1', role: 'user', content: 'Go' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Looking.',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'read', arguments: { path: 'a' } } }],
      },
      { id: 'a2', role: 'assistant', content: 'Request failed', metadata: { isError: true } },
      { id: 'a3', role: 'assistant', content: '   ' },
    ]);
    expect(prepared.appended).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Go' }] },
      { role: 'assistant', content: [
        { type: 'text', text: 'Looking.' },
        { type: 'tool_use', id: 't1', name: 'read', input: { path: 'a' } },
      ] },
    ]);
    expect(prepared.coveredMessageIds).toEqual(['u1', 'a1', 'a2', 'a3']);
  });

  it('merges parallel tool results into one user message ahead of reminder text', () => {
    const prepared = prepare([
      { id: 'u1', role: 'user', content: 'Go' },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'read', arguments: {} } },
          { id: 't2', type: 'function', function: { name: 'grep', arguments: {} } },
        ],
      },
      { id: 'e1', role: 'system', content: 'reminder', metadata: { ephemeral: true } },
      { id: 'r1', role: 'tool', tool_call_id: 't1', content: 'one' },
      { id: 'r2', role: 'tool', tool_call_id: 't2', content: 'two', is_error: true },
    ]);
    expect(prepared.appended).toHaveLength(3);
    expect(prepared.appended[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'one' },
        { type: 'tool_result', tool_use_id: 't2', content: 'two', is_error: true },
        { type: 'text', text: 'reminder' },
      ],
    });
  });

  it('starts a new user message instead of mutating a persisted trailing user message', () => {
    const persisted: WireMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'old' }] }];
    const snapshot = JSON.stringify(persisted);
    const prepared = prepare(
      [{ id: 'u2', role: 'user', content: 'new' }],
      state({ messages: persisted }),
    );
    expect(prepared.appended).toEqual([{ role: 'user', content: [{ type: 'text', text: '\n\nnew' }] }]);
    expect(prepared.persisted).toBe(persisted);
    expect(JSON.stringify(persisted)).toBe(snapshot);
  });

  it('skips covered ids and the pending assistant, ignoring ids outside the window', () => {
    const prepared = prepare([
      { id: 'u1', role: 'user', content: 'old' },
      { id: 'a1', role: 'assistant', content: 'Done', tool_calls: [] },
      { id: 'u2', role: 'user', content: 'new' },
    ], state({
      messages: [{ role: 'user', content: 'x' }],
      coveredMessageIds: ['u1', 'gone'],
      pendingAssistant: { content: 'Done', toolCallIds: [] },
    }));
    expect(prepared.appended).toEqual([{ role: 'user', content: [{ type: 'text', text: '\n\nnew' }] }]);
    expect(prepared.coveredMessageIds).toEqual(['u1', 'a1', 'u2']);
    expect(prepared.pendingAssistant).toBeUndefined();
  });

  it('keeps arbitrary prefix blocks in order and excludes only the marked suffix from replay', () => {
    const user = (content: string, uncachedTail = false): Message => ({
      role: 'user', content, metadata: { uncachedTail },
    });
    const messages = [user('one'), user('two', true), user('three'), user('four', true), user('five', true)];
    const result = prepare(messages);
    const text = (value: string) => ({ type: 'text', text: value });
    expect(result.appended[0]!.content).toEqual(['one', '\n\ntwo', '\n\nthree'].map(text));
    expect(result.tail).toEqual(['four', 'five'].map(text));
    expect(requestMessages(result)[0]!.content)
      .toEqual(messages.map((m, index) => text((index ? '\n\n' : '') + m.content)));
    expect(prepare(messages, undefined, false).tail).toEqual([]);
  });

  it('never covers ephemeral messages and can exclude them', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Go' },
      { id: 'e1', role: 'system', content: 'now', metadata: { ephemeral: true } },
    ];
    const withReminder = prepare(messages);
    expect(withReminder.coveredMessageIds).toEqual(['u1']);
    expect(withReminder.appended[0]!.content).toHaveLength(2);
    expect(prepare(messages, undefined, false).appended[0]!.content).toHaveLength(1);
  });

  describe('tool_use/tool_result pairing', () => {
    const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'read', arguments: {} } });
    const answered: WireMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Go' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'big file' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'read', input: {} }] },
    ];

    it('pairs an ephemeral tool result with a persistent receipt and sends its payload only in the request', () => {
      const result: Message = { id: 'r1', role: 'tool', tool_call_id: 't1', content: 'big file', images: [PNG], metadata: { ephemeral: true } };
      const turn: Message[] = [
        { id: 'u1', role: 'user', content: 'Go' },
        { id: 'a1', role: 'assistant', content: '', tool_calls: [call('t1')] },
        result,
      ];
      const first = prepare(turn);
      const receipt = persistentMessage(result)!.content;
      expect(first.appended.at(-1)!.content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: receipt }]);
      expect(JSON.stringify(first.appended)).not.toContain('big file');
      expect(JSON.stringify(first.appended)).not.toContain(PNG);
      expect(first.coveredMessageIds).toContain('r1');
      expect(first.tail).toContainEqual({ type: 'text', text: '[Full output of tool call t1]\nbig file' });
      expect(JSON.stringify(first.tail)).toContain(PNG);
      const sent = requestMessages(first);
      expect(sent.at(-1)!.content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: receipt }, ...first.tail]);
      expect(prepare(turn, undefined, false).tail).toEqual([]);

      const next = prepare([
        ...turn,
        { id: 'a2', role: 'assistant', content: '', tool_calls: [call('t2')] },
        { id: 'r2', role: 'tool', tool_call_id: 't2', content: 'two' },
      ], state({
        messages: [...first.appended, { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'read', input: {} }] }],
        coveredMessageIds: first.coveredMessageIds,
        pendingAssistant: { content: '', toolCallIds: ['t2'] },
      }));
      expect(next.appended).toEqual([
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'two' }] },
      ]);
      expect(next.tail).toEqual([]);
      expect(JSON.stringify(requestMessages(next))).not.toContain('big file');
    });

    it('answers a call left unanswered before the next assistant turn when rebuilding without provider state', () => {
      const prepared = prepare([
        { id: 'u1', role: 'user', content: 'Go' },
        { id: 'a1', role: 'assistant', content: '', tool_calls: [call('t1')] },
        { id: 'a2', role: 'assistant', content: 'Next.' },
      ]);
      const roles = prepared.appended.map((message) => message.role);
      expect(roles).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(prepared.appended[2]!.content).toEqual([
        expect.objectContaining({ type: 'tool_result', tool_use_id: 't1', is_error: true }),
      ]);
    });

    it('drops a result whose call the stream already answered, such as a synthesized replacement', () => {
      const prepared = prepare([
        { id: 'u1', role: 'user', content: 'Go' },
        { id: 'a1', role: 'assistant', content: '', tool_calls: [call('t1')] },
        // Cleanup removed r1; reconciliation synthesized an id-less stand-in.
        { role: 'tool', tool_call_id: 't1', content: 'interrupted' },
        { id: 'a2', role: 'assistant', content: '', tool_calls: [call('t2')] },
        { id: 'r2', role: 'tool', tool_call_id: 't2', content: 'two' },
      ], state({
        messages: answered,
        coveredMessageIds: ['u1', 'a1'],
        pendingAssistant: { content: '', toolCallIds: ['t2'] },
      }));
      expect(prepared.appended).toEqual([
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'two' }] },
      ]);
    });

    it('drops a result that does not answer the immediately preceding assistant message', () => {
      const prepared = prepare([
        { id: 'u1', role: 'user', content: 'Go' },
        { id: 'a1', role: 'assistant', content: '', tool_calls: [call('t1')] },
        { id: 'r1', role: 'tool', tool_call_id: 't1', content: 'one' },
        { id: 'a2', role: 'assistant', content: 'Next.' },
        { id: 'r9', role: 'tool', tool_call_id: 't1', content: 'stray duplicate' },
      ]);
      expect(prepared.appended).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Go' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'one' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Next.' }] },
      ]);
    });

    it('recognizes the provider pairing rejections', () => {
      expect(isToolPairingRejection(new Error('messages.2.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_1'))).toBe(true);
      expect(isToolPairingRejection(new Error('`tool_use` ids were found without `tool_result` blocks immediately after: toolu_1'))).toBe(true);
      expect(isToolPairingRejection(new Error('prompt is too long'))).toBe(false);
    });
  });

  it('ignores provider state of another kind', () => {
    const prepared = prepare(
      [{ id: 'u1', role: 'user', content: 'Hi' }],
      { kind: 'openai-responses', items: [{ type: 'message' }], coveredMessageIds: ['u1'] },
    );
    expect(prepared.persisted).toEqual([]);
    expect(prepared.appended).toHaveLength(1);
  });

  it('attaches user images and nests tool images inside the tool_result', () => {
    const prepared = prepare([
      { id: 'u1', role: 'user', content: 'Look', images: [`data:image/jpeg;base64,${JPEG}`] },
      { id: 'a1', role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'shot', arguments: {} } }] },
      { id: 'r1', role: 'tool', tool_call_id: 't1', content: 'captured', images: [PNG] },
    ]);
    expect(prepared.appended[0]!.content).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } },
    ]);
    expect(prepared.appended[2]!.content).toEqual([{
      type: 'tool_result',
      tool_use_id: 't1',
      content: [
        { type: 'text', text: 'captured' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ],
    }]);
  });

  it('replaces images with a notice for text-only models', () => {
    const prepared = prepareConversation(
      [{ id: 'u1', role: 'user', content: 'Look', images: [PNG] }],
      undefined,
      { includeEphemeral: true, supportsImages: false },
    );
    expect(JSON.stringify(prepared.appended)).not.toContain('"image"');
    expect(JSON.stringify(prepared.appended)).toContain('does not support image input');
  });
});

describe('imageBlock', () => {
  it('detects media types from data URLs and magic bytes', () => {
    const type = (value: string) => (imageBlock(value).source as { media_type: string }).media_type;
    expect(type(`data:image/webp;base64,${WEBP}`)).toBe('image/webp');
    expect(type(PNG)).toBe('image/png');
    expect(type(JPEG)).toBe('image/jpeg');
    expect(type(GIF)).toBe('image/gif');
    expect(type(WEBP)).toBe('image/webp');
    expect(type(`data:application/octet-stream;base64,${JPEG}`)).toBe('image/jpeg');
  });
});

describe('toolDefinitions', () => {
  it('sorts by name and maps parameters to input_schema', () => {
    const fn = (name: string) => ({
      type: 'function' as const,
      function: { name, description: name, parameters: { type: 'object' as const, properties: {} } },
    });
    expect(toolDefinitions([fn('write'), fn('bash'), fn('read')]).map(tool => tool.name))
      .toEqual(['bash', 'read', 'write']);
    expect(toolDefinitions([fn('a')])[0]).toEqual({
      name: 'a', description: 'a', input_schema: { type: 'object', properties: {} },
    });
  });
});

describe('withCacheBreakpoints', () => {
  const marked = (value: unknown): string[] => {
    const hits: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) node.forEach((child, index) => walk(child, `${path}[${index}]`));
      else if (node && typeof node === 'object') {
        if ('cache_control' in node) hits.push(path);
        for (const [key, child] of Object.entries(node)) walk(child, `${path}.${key}`);
      }
    };
    walk(value, '');
    return hits;
  };

  const messages: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 't', name: 'x', input: {} },
      { type: 'thinking', thinking: '', signature: 'sig' },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }, { type: 'text', text: 'note' }] },
  ];

  it('targets the previous input even beyond the 20-block lookback', () => {
    const longReply: WireMessage = {
      role: 'assistant', content: Array.from({ length: 25 }, () => ({ type: 'text' as const, text: 'ok' })),
    };
    const result = withCacheBreakpoints(undefined, [messages[0]!, longReply, messages[2]!], 2);
    expect(marked(result.messages)).toEqual(['[0].content[0]', '[2].content[1]']);
  });

  it('marks system end, previous input and request end, skipping thinking', () => {
    const system = [{ type: 'text' as const, text: 'sys' }];
    const result = withCacheBreakpoints(system, messages, 2);
    expect(marked(result.system)).toEqual(['[0]']);
    expect(marked(result.messages)).toEqual(['[0].content[0]', '[2].content[1]']);
    expect(JSON.stringify(result.messages)).not.toMatch(/"thinking"[^}]*cache_control/);
  });

  it('does not mutate its inputs and marks the shared end once', () => {
    const snapshot = JSON.stringify(messages);
    const result = withCacheBreakpoints(undefined, messages, messages.length);
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(marked(result.messages)).toEqual(['[2].content[1]']);
    expect(result.system).toBeUndefined();
  });
});

describe('persistableContent', () => {
  it('keeps blocks exactly as returned, normalized to JSON', () => {
    class Block { type = 'text'; text = 'hi'; citations = null; }
    const content = persistableContent([
      new Block(),
      { type: 'thinking', thinking: 's', signature: 'abc' },
    ]);
    expect(content).toEqual([
      { type: 'text', text: 'hi', citations: null },
      { type: 'thinking', thinking: 's', signature: 'abc' },
    ]);
    expect(Object.getPrototypeOf(content[0])).toBe(Object.prototype);
  });

  it('drops thinking and tool calls from before the final fallback block only', () => {
    const fallback = { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } };
    const content = persistableContent([
      { type: 'thinking', thinking: 'x', signature: 's' },
      { type: 'text', text: 'partial' },
      { type: 'tool_use', id: 't0', name: 'n', input: {} },
      { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 'srv1', content: [] },
      { type: 'server_tool_use', id: 'srv2', name: 'web_search', input: {} },
      fallback,
      { type: 'thinking', thinking: 'y', signature: 's2' },
      { type: 'tool_use', id: 't1', name: 'n', input: {} },
    ]);
    expect(content.map(block => block.type)).toEqual([
      'text', 'server_tool_use', 'web_search_tool_result', 'fallback', 'thinking', 'tool_use',
    ]);
    expect(extractResponse(content).toolCalls.map(call => call.id)).toEqual(['t1']);
  });
});

describe('extractResponse', () => {
  it('joins text, collects summarized thinking and tool calls', () => {
    const result = extractResponse([
      { type: 'thinking', thinking: 'plan', signature: 's' },
      { type: 'redacted_thinking', data: 'x' },
      { type: 'text', text: 'a' },
      { type: 'tool_use', id: 't1', name: 'read', input: { p: 1 } },
      { type: 'text', text: 'b' },
    ]);
    expect(result.text).toBe('ab');
    expect(result.thinking).toBe('plan');
    expect(result.toolCalls).toEqual([
      { id: 't1', type: 'function', function: { name: 'read', arguments: { p: 1 } } },
    ]);
  });
});

describe('endsWithUnansweredToolUse', () => {
  it('is true only for a trailing assistant tool_use', () => {
    expect(endsWithUnansweredToolUse([
      { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'n', input: {} }] },
    ])).toBe(true);
    expect(endsWithUnansweredToolUse([
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ])).toBe(false);
    expect(endsWithUnansweredToolUse([])).toBe(false);
  });
});
