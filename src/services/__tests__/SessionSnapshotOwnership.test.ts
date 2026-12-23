import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../SessionManager.js';
import type { Message } from '../../types/index.js';
import { emptySemanticCheckpoint, type ConversationCheckpoint } from '../../agent/compaction/types.js';
import { ConversationManager } from '../../agent/ConversationManager.js';

describe('explicit session snapshot ownership', () => {
  let dir: string;
  let manager: SessionManager;

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'ally-session-snapshot-'));
    manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    await manager.createSession('owned');
  });

  afterEach(async () => {
    await manager.cleanup();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it.each([false, true])('preserves ephemeral tool completion across cleanup and reload (error=%s)', async isError => {
    const conversation = new ConversationManager();
    conversation.addMessage({
      id: 'call-message', role: 'assistant', content: '',
      tool_calls: [{ id: 'temporary-read', type: 'function', function: { name: 'read', arguments: {} } }],
    });
    conversation.addMessage({
      id: 'result-message', role: 'tool', tool_call_id: 'temporary-read', name: 'read',
      content: 'PRIVATE_EPHEMERAL_PAYLOAD', images: ['PRIVATE_IMAGE'], is_error: isError,
      metadata: { ephemeral: true, tool_status: { 'temporary-read': isError ? 'error' : 'success' } },
    });
    expect(JSON.stringify(conversation.getTranscript())).not.toContain('PRIVATE_');
    // A save while the payload is still live must already persist only its receipt.
    expect(await manager.saveSession('owned', conversation.getMessages(), conversation.getTranscript())).toBe(true);
    const restored = await new SessionManager({ sessionsDir: dir }).loadSession('owned');
    expect(JSON.stringify(restored)).not.toContain('PRIVATE_');
    expect(restored?.messages.at(-1)).toMatchObject({
      role: 'tool', tool_call_id: 'temporary-read', is_error: isError,
      metadata: { tool_status: { 'temporary-read': isError ? 'error' : 'success' } },
    });
    expect(conversation.cleanupEphemeralMessages()).toBe(1);
    expect(conversation.getMessages().at(-1)).toEqual(restored?.messages.at(-1));
    expect(conversation.cleanupEphemeralMessages()).toBe(0);
  });

  it('updates metadata without reading or rewriting archived history', async () => {
    const transcript: Message[] = Array.from({ length: 300 }, (_, index) => ({
      id: `history-${index}`, role: 'user', content: `message ${index}`,
    }));
    const messages = transcript.slice(-2);
    expect(await manager.saveSession('owned', messages, transcript)).toBe(true);
    const readSegment = vi.spyOn(manager as any, 'readTranscriptSegment');
    const storeSegment = vi.spyOn(manager as any, 'storeTranscriptSegment');
    expect(await manager.updateMetadata('owned', { title: 'updated' })).toBe(true);
    expect(readSegment).not.toHaveBeenCalled();
    expect(storeSegment).not.toHaveBeenCalled();
    // Both the existing manager and a new reader must expose complete history.
    for (const reader of [manager, new SessionManager({ sessionsDir: dir })]) {
      const restored = await reader.loadSession('owned');
      expect(restored?.transcript).toEqual(transcript);
      expect(restored?.messages).toEqual(messages);
      expect(restored?.metadata!.title).toBe('updated');
    }
  });

  it.each(['save', 'replace', 'checkpoint'] as const)('owns messages and related state at %s admission', async mode => {
    const messages: Message[] = [{ id: 'm1', role: 'user', content: 'submitted' }];
    const transcript = structuredClone(messages);
    const checkpoint: ConversationCheckpoint = {
      id: 'checkpoint', generation: 1, createdAt: new Date().toISOString(),
      trigger: 'manual', phase: 'manual', strategy: 'local-structured', portability: 'model-validated',
      provider: 'ollama', model: 'test',
      source: { firstMessageId: 'm1', lastMessageId: 'm1', messageIds: ['m1'], digest: 'digest' },
      retainedMessageIds: ['m1'], semanticState: emptySemanticCheckpoint(),
      providerState: { kind: 'openai-responses', items: [{ text: 'submitted' }], coveredMessageIds: ['m1'] },
      replacementMessages: messages,
      budget: { contextWindow: 32768, estimatedBefore: 100, triggerBudget: 200, targetBudget: 100,
        outputReserve: 20, safetyReserve: 20, after: 80 },
    };
    const expected = structuredClone({ messages, transcript, checkpoint });
    const saving = mode === 'save'
      ? manager.saveSession('owned', messages, transcript, checkpoint)
      : mode === 'replace'
        ? manager.replaceConversation(messages, transcript, checkpoint.providerState)
        : manager.commitConversationCheckpoint(messages, transcript, checkpoint);
    messages[0]!.content = 'later mutation';
    transcript[0]!.content = 'later transcript';
    checkpoint.retainedMessageIds.push('later');
    if (checkpoint.providerState.kind === 'openai-responses') checkpoint.providerState.items.push('later');
    expect(await saving).toBe(true);
    const restored = await new SessionManager({ sessionsDir: dir }).loadSession('owned');
    expect(restored?.messages).toEqual(expected.messages);
    expect(restored?.transcript).toEqual(expected.transcript);
    if (mode !== 'replace') expect(restored?.conversation_checkpoint).toEqual(expected.checkpoint);
    if (mode !== 'save') expect(restored?.provider_state).toEqual(expected.checkpoint.providerState);
  });

  it('captures metadata before a pending autosave is drained and preserves unrelated fields', async () => {
    await manager.updateMetadata('owned', { title: 'existing title' });
    await manager.autoSave([{ id: 'pending', role: 'user', content: 'pending message' }]);
    const metadata = { pendingToolCleanups: ['submitted'] };
    const saving = manager.updateMetadata('owned', metadata);
    metadata.pendingToolCleanups.push('later mutation');
    expect(await saving).toBe(true);
    const restored = await new SessionManager({ sessionsDir: dir }).loadSession('owned');
    expect(restored?.metadata).toMatchObject({ title: 'existing title', pendingToolCleanups: ['submitted'] });
    expect(restored?.messages[0]?.content).toBe('pending message');
  });

  it('retains every admitted snapshot across overlapping session switches', async () => {
    await manager.createSession('second');
    await manager.createSession('third');
    manager.setCurrentSession('owned');
    await manager.autoSave([{ role: 'user', content: 'first snapshot' }]);
    const original = (manager as any).mutateSessionIncremental.bind(manager);
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(manager as any, 'mutateSessionIncremental').mockImplementation(async (...args) => {
      if (args[0] === 'owned') {
        entered();
        await gate;
      }
      return original(...args);
    });
    manager.setCurrentSession('second');
    const second = manager.autoSave([{ role: 'user', content: 'second snapshot' }]);
    try {
      await ready;
      manager.setCurrentSession('third');
      expect(await manager.autoSave([{ role: 'user', content: 'third snapshot' }])).toBe(true);
      release();
      expect(await second).toBe(true);
      await manager.forceSave();
      const reader = new SessionManager({ sessionsDir: dir });
      for (const [name, content] of [['owned', 'first snapshot'], ['second', 'second snapshot'], ['third', 'third snapshot']] as const) {
        expect((await reader.loadSession(name))?.messages[0]?.content).toBe(content);
      }
    } finally { release(); }
  });
});
