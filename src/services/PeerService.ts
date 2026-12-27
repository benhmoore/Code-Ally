import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { PeerRecord } from '../types/index.js';
import { PeerTransport, type PeerIdentity, type PeerMessage } from './peers/index.js';

/** Owns one launch address. Neither the inbox nor the outbox is restored from history. */
export class PeerService {
  readonly workspace = realpathSync(process.cwd());
  private transport?: PeerTransport;
  private generation = 0;
  private closed = false;
  private name = `ally-${randomUUID().slice(0, 6)}`;
  private wake = true;
  private requested = false;
  private live: PeerIdentity[] = [];
  private inbox: PeerMessage[] = [];
  private chain?: PeerMessage;
  private readonly pending = new Map<string, PeerRecord>();
  private readonly seen = new Map<string, number>();
  private traffic: { key: string; time: number }[] = [];
  private readonly changes = new Set<() => void>();
  private readonly records = new Set<(record: PeerRecord) => void>();
  private lifecycle = Promise.resolve();

  constructor(private readonly session: () => string | null | undefined, private readonly runtimeDir?: string,
    private readonly presence?: () => { busy: boolean; title?: string }) {}

  get enabled() { return !!this.transport; }
  get self() { return this.transport?.self; }
  get alias() { return this.name; }
  get peers(): readonly PeerIdentity[] { return this.live; }
  get autoWake() { return this.enabled && this.wake; }
  set autoWake(value: boolean) { this.wake = value; this.notify(); }

  subscribe(listener: () => void) {
    this.changes.add(listener);
    return () => { this.changes.delete(listener); };
  }
  onRecord(listener: (record: PeerRecord) => void) {
    this.records.add(listener);
    return () => { this.records.delete(listener); };
  }
  private notify() { for (const listener of this.changes) listener(); }
  private record(record: PeerRecord) { for (const listener of this.records) listener(record); }

  async setAlias(value: string) {
    const alias = value.trim();
    if (!alias || alias.length > 128 || /[\p{Cc}\p{Cf}\s]/u.test(alias) || alias.startsWith('session:')) {
      throw new Error('Use a single visible alias of up to 128 characters.');
    }
    await this.transport?.setAlias(alias);
    this.name = alias;
    this.notify();
  }

  setEnabled(value: boolean): Promise<void> {
    if (this.closed) return this.lifecycle;
    this.requested = value;
    if (!value) {
      for (const record of this.pending.values()) this.record({ ...record, status: 'unconfirmed' });
      return this.reset();
    }
    const generation = this.generation;
    const start = this.lifecycle.then(async () => {
      if (this.closed || generation !== this.generation || this.transport) return;
      // The first save assigns a name to an already live conversation.
      // Keep its transport identity stable, then pin the assigned name.
      let session = this.session();
      const isCurrent = () => {
        const current = this.session();
        session ??= current;
        return current === session;
      };
      const transport: PeerTransport = new PeerTransport({ sessionId: session || randomUUID(), cwd: this.workspace,
        runtimeDir: this.runtimeDir, alias: this.name,
        activity: crossProject => {
          const presence = this.presence?.();
          const state = this.inbox.length ? 'queued' : presence?.busy ? 'working' : 'idle';
          const title = !crossProject && presence?.title?.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
          return title ? `${state}: ${title.slice(0, 110)}` : state;
        },
        onMessage: message => this.transport === transport && isCurrent() && this.receive(message),
      });
      try { await transport.start(); }
      catch (error) { await transport.stop(); throw error; }
      if (this.generation !== generation || !isCurrent()) return transport.stop();
      this.transport = transport;
      this.notify();
    });
    this.lifecycle = start.catch(() => undefined);
    return start;
  }

  reset(): Promise<void> {
    this.generation++;
    const previous = this.transport;
    this.transport = undefined;
    this.live = [];
    this.inbox = [];
    this.chain = undefined;
    this.seen.clear();
    this.pending.clear();
    this.traffic = [];
    const stop = this.lifecycle.then(() => previous?.stop());
    this.lifecycle = stop.catch(() => undefined);
    this.notify();
    if (this.requested && !this.closed) void this.setEnabled(true);
    return this.lifecycle;
  }
  cleanup() { this.closed = true; return this.reset(); }

  async refresh() {
    const transport = this.transport;
    if (!transport) return;
    const peers = await transport.discover();
    if (this.transport !== transport) return;
    this.live = peers.filter(peer => peer.id !== transport.self.id);
    this.notify();
  }

  peekInbox(): readonly PeerMessage[] { return this.inbox; }
  consumeInbox(ids: string[]) {
    for (const message of this.inbox) {
      if (ids.includes(message.id) && (!this.chain || message.hops >= this.chain.hops)) this.chain = message;
    }
    this.inbox = this.inbox.filter(message => !ids.includes(message.id));
    this.notify();
  }
  resetChain() { this.chain = undefined; }

  private admit(key: string, time: number) {
    this.traffic = this.traffic.filter(entry => time - entry.time < 60_000);
    if (this.traffic.length >= 128 || this.traffic.filter(entry => entry.key === key).length >= 16) return false;
    this.traffic.push({ key, time });
    return true;
  }

  private receive(message: PeerMessage) {
    const now = Date.now();
    for (const [key, expiry] of this.seen) if (expiry <= now) this.seen.delete(key);
    const { sender, id, text, timestamp } = message;
    const key = `${sender.id}:${id}`;
    if (this.seen.has(key)) return true;
    if (message.expiresAt <= now || this.inbox.length >= 32 || this.seen.size >= 256 ||
        this.inbox.reduce((sum, item) => sum + item.text.length, text.length) > 16_000 || !this.admit(`in:${sender.id}`, now)) return false;
    this.seen.set(key, message.expiresAt);
    this.inbox = [...this.inbox, message];
    if (!this.live.some(peer => peer.id === sender.id)) this.live = [...this.live, sender];
    this.record({ id, peerId: sender.id, alias: `${sender.alias} (${sender.project})`, text, timestamp, direction: 'incoming', status: 'accepted' });
    this.notify();
    return true;
  }

  send(target: string, text: string, model = false) {
    const transport = this.transport;
    if (!transport) throw new Error('Session messaging is off.');
    const namespaced = target.startsWith('session:');
    const address = namespaced ? target.slice(8) : target;
    const matches = this.live.filter(peer => peer.id === address || (!namespaced && peer.alias === address));
    if (matches.length !== 1) throw new Error(matches.length ? 'Ambiguous alias. Use session:<id>.' : 'Unknown peer. Refresh the peer list.');
    const peer = matches[0]!;
    if (!text.trim() || Buffer.byteLength(text) > 8192) throw new Error('Send 1–8192 bytes of text.');
    const parent = model ? this.chain : undefined;
    if (parent && parent.hops >= 4) throw new Error('Session reply limit reached. Wait for human input.');
    const timestamp = Date.now();
    if (this.pending.size >= 32 || !this.admit(`out:${peer.id}`, timestamp)) throw new Error('Session message budget exhausted. Try again later.');
    const id = randomUUID();
    const message: PeerMessage = { id, sender: transport.self, text, timestamp, expiresAt: timestamp + 60_000,
      conversationId: parent?.conversationId ?? id, replyTo: parent?.id, hops: parent ? parent.hops + 1 : 0 };
    const record: PeerRecord = { id, alias: `${peer.alias} (${peer.project})`, peerId: peer.id, text, timestamp, direction: 'outgoing', status: 'queued' };
    this.pending.set(id, record);
    this.record(record);
    void transport.send(peer, message).catch(() => ({ status: 'unconfirmed' as const }))
      .then(result => {
        if (this.transport === transport && this.pending.delete(id)) this.record({ ...record, ...result });
      });
    return { id };
  }
}
