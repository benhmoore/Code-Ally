import { mkdtemp, rm } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { PeerService } from '../PeerService.js';
import type { PeerRecord } from '../../types/index.js';
import { getRuntimeToolEligibilityExclusions } from '../../tools/runtimeToolSelection.js';

describe('PeerService', () => {
  it('exposes discovery and send together only for enabled main sessions', () => {
    const exclusions = (peersEnabled: boolean) => getRuntimeToolEligibilityExclusions({ planModeActive: false, peersEnabled });
    for (const name of ['list-peers', 'send-message']) {
      expect(exclusions(false)).toContain(name);
      expect(exclusions(true)).not.toContain(name);
    }
  });

  it.skipIf(process.platform === 'win32')('routes exact live addresses, bounds admission and invalidates on reset', async () => {
    const dir = await mkdtemp('/tmp/ally-app-');
    let session: string | null = null;
    const a = new PeerService(() => session, dir);
    const b = new PeerService(() => 'second', dir, () => ({ busy: true, title: 'Image previews' }));
    const c = new PeerService(() => 'third', dir);
    const records: PeerRecord[] = [];
    a.onRecord(record => records.push(record));
    try {
      expect(() => a.send('api', 'hello')).toThrow(/off/);
      await b.setAlias('api');
      await c.setAlias('api');
      await Promise.all([a, b, c].map(peer => peer.setEnabled(true)));
      expect(a.autoWake).toBe(true);
      await a.refresh();
      expect(a.peers.find(peer => peer.id === b.self!.id)?.activity).toBe('working: Image previews');
      expect(() => a.send('api', 'hello')).toThrow(/Ambiguous/);
      const target = `session:${b.self!.id}`;
      expect(() => a.send(target, '😂'.repeat(2049))).toThrow(/8192/);
      const { id } = a.send(target, 'hello');
      expect(records.map(r => r.status)).toEqual(['queued']);
      expect(records[0]?.alias).toBe(`api (${b.self!.project})`);
      await vi.waitFor(() => expect(records.map(r => r.status)).toEqual(['queued', 'accepted']));
      expect(b.peekInbox().map(m => m.id)).toEqual([id]);
      b.consumeInbox([id]);
      session = 'first'; // Initial autosave between the question and its reply.
      b.send(`session:${a.self!.id}`, 'reply', true);
      await vi.waitFor(() => expect(a.peekInbox()[0]).toMatchObject({ conversationId: id, replyTo: id, hops: 1 }));
      expect(c.peekInbox()).toEqual([]);
      a.send(target, 'a'.repeat(8100));
      await vi.waitFor(() => expect(b.peekInbox()).toHaveLength(1));
      const overflow = a.send(target, 'b'.repeat(8100));
      await vi.waitFor(() => expect(records.some(record => record.id === overflow.id && record.status === 'failed')).toBe(true));
      expect(b.peekInbox()).toHaveLength(1);
      b.autoWake = false;
      await b.reset();
      expect(b.enabled).toBe(true);
      expect(b.autoWake).toBe(false);
      await a.refresh();
      expect(() => a.send(target, 'stale')).toThrow(/Unknown/);
      expect(b.peekInbox()).toEqual([]);
      await b.setEnabled(false);
      await b.reset();
      expect(b.enabled).toBe(false);
    } finally {
      await Promise.all([a, b, c].map(peer => peer.cleanup()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
