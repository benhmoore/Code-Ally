import { describe, expect, it } from 'vitest';
import { evictStaleToolOutputs } from '../compaction/ToolOutputEviction.js';
import type { Message } from '../../types/index.js';

// Deterministic estimator for tests: ~4 chars per token.
const estimate = (message: Message) => Math.ceil(message.content.length / 4);
const estimateFull = (message: Message) => Math.ceil(JSON.stringify(message).length / 4);
const writePolicy = (toolName: string) => toolName === 'write' ? {
  payloadPaths: [['content']] as const,
  durableReceipt: 'successful-tool-result' as const,
} : undefined;

function result(id: string, content: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    role: 'tool',
    name: 'read',
    tool_call_id: `call-${id}`,
    content: `[Tool Call ID: call-${id}]\n${content}`,
    timestamp: 1,
    ...overrides,
  };
}

const bigPayload = 'line of file content\n'.repeat(220); // ~1155 tokens

describe('evictStaleToolOutputs', () => {
  it('evicts old large successful results and protects the recent working set', () => {
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'build it', timestamp: 1 },
      result('old-1', bigPayload),
      result('old-2', bigPayload),
      result('new-1', bigPayload),
      result('new-2', bigPayload),
    ];

    const { messages: evicted, evictedCount, reclaimedTokens } = evictStaleToolOutputs(messages, estimate);

    expect(evictedCount).toBe(2);
    expect(reclaimedTokens).toBeGreaterThan(900);
    // Old payloads became honest stubs that keep the call-id line.
    for (const id of ['old-1', 'old-2']) {
      const message = evicted.find(m => m.id === id)!;
      expect(message.metadata?.contentEvicted).toBe(true);
      expect(message.content).toContain(`[Tool Call ID: call-${id}]`);
      expect(message.content).toContain('evicted to reclaim context');
      expect(message.content).toContain('read result');
      expect(message.content).not.toContain('line of file content');
    }
    // The working set and non-tool messages are untouched, by reference.
    expect(evicted.find(m => m.id === 'new-1')).toBe(messages[3]);
    expect(evicted.find(m => m.id === 'new-2')).toBe(messages[4]);
    expect(evicted.find(m => m.id === 'u')).toBe(messages[0]);
    // Input messages were not mutated.
    expect(messages[1]!.content).toContain('line of file content');
    expect(messages[1]!.metadata?.contentEvicted).toBeUndefined();
  });

  it('scales observation retention with the context window and stops after sufficient savings', () => {
    const messages = [result('large', 'x'.repeat(24000)), ...Array.from({ length: 15 }, (_, i) => result(String(i), bigPayload))];
    expect(evictStaleToolOutputs(messages, estimate, undefined, 524288).evictedCount).toBe(1);
    const limited = evictStaleToolOutputs(messages, estimate, undefined, 32768, 5000);
    expect(limited.evictedCount).toBe(1);
    expect(limited.messages[0]?.metadata?.contentEvicted).toBe(true);
  });

  it('keeps an outline of an old read from the text its session keeps', () => {
    const source = 'export function isSolid(id) {\n' + '  return true;\n'.repeat(400) + '}';
    const numbered = source.split('\n').map((line, index) => `${String(index + 1).padStart(6)}\t${line}`).join('\n');
    const old = result('old', numbered, { metadata: { tool_result: { 'call-old': { display_content: numbered } } } });
    const { messages: [evicted] } = evictStaleToolOutputs(
      [old, result('new-1', bigPayload), result('new-2', bigPayload)], estimate);
    expect(evicted!.metadata?.contentEvicted).toBe(true);
    expect(evicted!.content).toContain('export function isSolid(id)');
  });

  it('protects modest reads across batches until they become stale', () => {
    const messages = Array.from({ length: 9 }, (_, i) => result(String(i), 'x'.repeat(3200)));
    const reclaimed = evictStaleToolOutputs(messages, estimate);
    expect(reclaimed.evictedCount).toBe(1);
    expect(reclaimed.messages[0]?.metadata?.contentEvicted).toBe(true);
  });

  it('retains visible API declarations and unresolved file diagnostics', () => {
    const source = '=== a.ts ===\n    1\texport function draw(radius: number) {\n    2\t  work();';
    const messages = [
      result('api', bigPayload, { metadata: { tool_result: { 'call-api': { content: source } } } }),
      result('edit', bigPayload, { name: 'apply-patch', metadata: {
        tool_result: { 'call-edit': { content: 'edited', file_check: { passed: false } } },
      } }),
      result('new-1', 'x'), result('new-2', 'x'),
    ];
    const compacted = evictStaleToolOutputs(messages, estimate);
    expect(compacted.messages[0]?.content).toContain('export function draw(radius: number)');
    expect(compacted.messages[0]?.content).not.toContain('work();');
    expect(compacted.messages[1]).toBe(messages[1]);
  });

  it('never evicts errors, small results, or already-evicted stubs', () => {
    const messages: Message[] = [
      result('error', bigPayload, { is_error: true }),
      result('small', 'Created new file /repo/a.ts (306 bytes)'),
      result('stubbed', bigPayload, { metadata: { contentEvicted: true } }),
      result('big-old', bigPayload),
      result('new-1', bigPayload),
      result('new-2', bigPayload),
    ];

    const { messages: evicted, evictedCount } = evictStaleToolOutputs(messages, estimate);

    expect(evictedCount).toBe(1);
    expect(evicted.find(m => m.id === 'big-old')!.metadata?.contentEvicted).toBe(true);
    expect(evicted.find(m => m.id === 'error')!.content).toContain('line of file content');
    expect(evicted.find(m => m.id === 'small')!.content).toContain('Created new file');
  });

  it('reports a no-op when nothing qualifies', () => {
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'hello', timestamp: 1 },
      result('only', bigPayload),
    ];

    const { evictedCount, reclaimedTokens } = evictStaleToolOutputs(messages, estimate);

    expect(evictedCount).toBe(0);
    expect(reclaimedTokens).toBe(0);
  });

  it('evicts bulky arguments from old successful writes while preserving an API outline', () => {
    const source = [
      'export class World {',
      '  getBlock(x, y, z) { return 0; }',
      '  setBlock(x, y, z, value) { return value; }',
      '}',
      'export function createWorld() { return new World(); }',
      'const filler = "' + 'x'.repeat(2_000) + '";',
    ].join('\n');
    const messages: Message[] = [{
      id: 'assistant-old', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'call-old', type: 'function', function: {
        name: 'write', arguments: { file_path: '/repo/world.js', content: source },
      } }],
    }, result('old', 'Created new file /repo/world.js (2200 bytes)', {
      name: 'write', tool_call_id: 'call-old',
    }), result('new-1', bigPayload), result('new-2', bigPayload)];

    const reclaimed = evictStaleToolOutputs(messages, estimateFull, writePolicy);
    const call = reclaimed.messages[0]!.tool_calls![0]!;
    const args = call.function.arguments;

    expect(reclaimed.evictedCount).toBeGreaterThanOrEqual(1);
    expect(reclaimed.reclaimedTokens).toBeGreaterThan(300);
    expect(args.file_path).toBe('/repo/world.js');
    expect(args).not.toHaveProperty('content');
    expect(reclaimed.messages[1]!.content).toContain('export class World');
    expect(reclaimed.messages[1]!.content).toContain('getBlock(x, y, z)');
    expect(reclaimed.messages[1]!.content).toContain('Historical tool input payload omitted');
    expect(reclaimed.messages[1]!.tool_call_id).toBe(call.id);
    expect(reclaimed.reclaimedTokens).toBe(
      messages.reduce((sum, message) => sum + estimateFull(message), 0)
      - reclaimed.messages.reduce((sum, message) => sum + estimateFull(message), 0),
    );
    expect(reclaimed.messages[0]!.metadata?.toolArgumentsEvicted).toBe(true);
    // The durable input array remains untouched.
    expect(messages[0]!.tool_calls![0]!.function.arguments.content).toBe(source);
    expect(messages[1]!.content).not.toContain('Historical tool input');
    const again = evictStaleToolOutputs(reclaimed.messages, estimateFull, writePolicy);
    expect(again.messages[0]!.tool_calls![0]!.function.arguments).not.toHaveProperty('content');
    expect(again.messages[1]!.content).toContain('export class World');
    expect(again.messages[1]!.content.match(/Historical tool input payload omitted/g)).toHaveLength(1);
  });

  it('prioritizes exported callables over long runs of exported constants', () => {
    const constants = Array.from({ length: 20 }, (_, index) => `export const VALUE_${index} = ${index};`).join('\n');
    const source = `${constants}\nexport function isSolid(id) { return id > 0; }\nexport class Registry {}\n// ${'x'.repeat(2000)}`;
    const messages: Message[] = [{
      id: 'assistant-old', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'call-old', type: 'function', function: {
        name: 'write', arguments: { file_path: '/repo/blocks.js', content: source },
      } }],
    }, result('old', 'created', { name: 'write', tool_call_id: 'call-old' }), result('new-1', bigPayload), result('new-2', bigPayload)];

    const compacted = evictStaleToolOutputs(messages, estimateFull, writePolicy);
    const outline = compacted.messages[1]!.content;

    expect(outline).toContain('export function isSolid(id)');
    expect(outline).toContain('export class Registry');
  });

  it('does not evict arguments for failed or recent mutations', () => {
    const source = 'export const value = 1;\n' + 'x'.repeat(2_000);
    const assistant = (id: string): Message => ({
      id: `assistant-${id}`, role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: `call-${id}`, type: 'function', function: {
        name: 'write', arguments: { file_path: `/repo/${id}.js`, content: source },
      } }],
    });
    const messages = [
      assistant('failed'), result('failed', 'permission denied', {
        name: 'write', tool_call_id: 'call-failed', is_error: true,
      }),
      assistant('recent-1'), result('recent-1', 'ok', { name: 'write', tool_call_id: 'call-recent-1' }),
      assistant('recent-2'), result('recent-2', 'ok', { name: 'write', tool_call_id: 'call-recent-2' }),
    ];

    const reclaimed = evictStaleToolOutputs(messages, estimateFull, writePolicy);
    expect(reclaimed.messages.find(message => message.id === 'assistant-failed')!
      .tool_calls![0]!.function.arguments.content).toBe(source);
    expect(reclaimed.messages.find(message => message.id === 'assistant-recent-1')!
      .tool_calls![0]!.function.arguments.content).toBe(source);
  });

  it('retains the payloads of other tools unless the tool explicitly opts in', () => {
    const content = 'external payload\n'.repeat(200);
    const messages: Message[] = [{
      id: 'assistant-old', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'call-old', type: 'function', function: {
        name: 'publish', arguments: { content },
      } }],
    }, result('old', 'published', {
      name: 'publish', tool_call_id: 'call-old',
    }), result('new-1', bigPayload), result('new-2', bigPayload)];

    const compacted = evictStaleToolOutputs(messages, estimateFull, writePolicy);
    expect(compacted.messages[0]!.tool_calls![0]!.function.arguments.content).toBe(content);
    expect(compacted.messages[0]!.metadata?.toolArgumentsEvicted).toBeUndefined();
  });

  it('omits only declared nested payloads and leaves unfinished calls intact', () => {
    const args = { target: '/repo/data', operation: { text: 'large payload\n'.repeat(500), mode: 'replace' } };
    const messages: Message[] = [{
      role: 'assistant', content: '', tool_calls: [
        { id: 'old', type: 'function', function: { name: 'custom', arguments: args } },
        { id: 'pending', type: 'function', function: { name: 'custom', arguments: args } },
      ],
    }, result('old', bigPayload, { tool_call_id: 'old' }), result('recent-1', 'ok'), result('recent-2', 'ok')];
    const original = structuredClone(messages);
    const compacted = evictStaleToolOutputs(messages, estimateFull, () => ({
      payloadPaths: [['operation', 'text']], durableReceipt: 'successful-tool-result',
    }));
    expect(compacted.messages[0]!.tool_calls![0]!.function.arguments).toEqual({
      target: '/repo/data', operation: { mode: 'replace' },
    });
    expect(compacted.messages[0]!.tool_calls![1]!.function.arguments).toEqual(args);
    expect(compacted.messages[1]!.content).toContain('Historical tool input payload omitted');
    expect(compacted.messages[1]!.metadata?.contentEvicted).toBe(true);
    expect(messages).toEqual(original);
  });
});
