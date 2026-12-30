import { UserError } from '../utils/UserError.js';
import { generateMessageId } from '../utils/id.js';

export interface PendingConversationInput {
  readonly id: string;
  readonly text: string;
  /** Paused by an interrupt until `resume`, or left over when the conversation ended. */
  readonly status?: 'paused' | 'not_sent';
}

export interface EnqueueOptions {
  /** Not from a person, so it does not belong in the queue that is shown. */
  internal?: boolean;
  /** An interrupt pauses it instead of discarding it. Only for a sender who can resume it. */
  pausable?: boolean;
  /** Explicitly queued follow-ups join a paused queue without starting it. */
  joinPaused?: boolean;
}

interface PendingOperation {
  input: PendingConversationInput;
  internal: boolean;
  pausable: boolean;
  execute: (text: string, signal: AbortSignal) => Promise<void>;
  settle: (error?: unknown) => void;
}

/** Serial admission at the owning conversation's completed-turn boundary. */
export class ConversationInputQueue {
  private pending: PendingOperation[] = [];
  private snapshot: readonly PendingConversationInput[] = [];
  private readonly listeners = new Set<() => void>();
  private active = false;
  private held = false;
  private closed = false;
  // Taking back the last paused row temporarily leaves no row carrying its status.
  private editingPaused = false;
  private activeController?: AbortController;
  private activeOperation?: PendingOperation;
  private activeStarted = false;
  /** Work that runs next to a turn rather than after it. */
  private readonly beside = new Set<AbortController>();

  constructor(private readonly isBusy: () => boolean) {}

  /** Whether something waits that will run by itself. */
  hasPending(): boolean { return this.next() >= 0; }

  isExecuting(): boolean { return this.active || this.held || this.beside.size > 0; }

  /** Reserve an idle owner while its non-turn resources are rebound. */
  holdWhileIdle(): () => void {
    if (this.closed) throw new Error('Conversation is closed');
    if (this.isExecuting() || this.hasPending() || this.isBusy()) {
      throw new UserError('Wait for active and queued work to finish before changing conversation state');
    }
    // Paused submissions are idle for shutdown, but sending the next message
    // automatically resumes them. They must stay with their original history.
    if (this.pending.some(operation => operation.input.status === 'paused')) {
      throw new UserError('Send or remove paused messages before changing conversation state');
    }
    this.editingPaused = false;
    this.held = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held = false;
      this.listeners.forEach(listener => listener());
      this.drain();
    };
  }

  whenIdle(): Promise<void> {
    const idle = () => !this.isExecuting() && !this.hasPending();
    if (idle()) return Promise.resolve();
    return new Promise(resolve => {
      const unsubscribe = this.subscribe(() => {
        if (idle()) { unsubscribe(); resolve(); }
      });
    });
  }

  getSnapshot = (): readonly PendingConversationInput[] => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  enqueue(text: string, execute: (text: string, signal: AbortSignal) => Promise<void>,
    { internal = false, pausable = false, joinPaused = false }: EnqueueOptions = {}): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Conversation is closed'));
    if (!text.trim()) return Promise.resolve();
    const paused = joinPaused && pausable && (this.editingPaused ||
      this.pending.some(operation => operation.input.status === 'paused'));
    if (!internal) this.editingPaused = false;
    const input: PendingConversationInput = { id: generateMessageId(), text, ...(paused && { status: 'paused' }) };
    const completion = new Promise<void>((resolve, reject) => {
      this.pending.push({
        input, execute, internal, pausable,
        settle: error => error === undefined ? resolve() : reject(error),
      });
    });
    this.publish();
    this.drain();
    return completion;
  }

  discardEdit(): void { this.editingPaused = false; }

  remove(id: string, intent: 'cancel' | 'edit' = 'cancel'): PendingConversationInput | undefined {
    if (this.closed) {
      const input = this.snapshot.find(item => item.id === id);
      this.snapshot = this.snapshot.filter(item => item.id !== id);
      this.listeners.forEach(listener => listener());
      return input;
    }
    const index = this.pending.findIndex(item => item.input.id === id);
    if (index < 0) return undefined;
    const [operation] = this.pending.splice(index, 1);
    this.editingPaused = intent === 'edit' && operation!.input.status === 'paused';
    operation!.settle();
    this.publish();
    return operation!.input;
  }

  /** Run something next to the turn in progress. What waits for a turn waits for it too. */
  async runBeside(execute: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.closed) throw new Error('Conversation is closed');
    const controller = new AbortController();
    this.beside.add(controller);
    this.listeners.forEach(listener => listener());
    try {
      // The conversation is being rebound, and it is about the one after that.
      if (this.held) await new Promise<void>(resolve => {
        const unsubscribe = this.subscribe(() => {
          if (!this.held || this.closed) { unsubscribe(); resolve(); }
        });
      });
      if (!controller.signal.aborted) await execute(controller.signal);
    } finally {
      this.beside.delete(controller);
      this.listeners.forEach(listener => listener());
      this.drain();
    }
  }

  /** Stop what runs. What a person queued stays, and waits until they say so. */
  interrupt(): void {
    if (this.closed) return;
    this.activeController?.abort();
    this.beside.forEach(controller => controller.abort());
    if (this.activeOperation?.pausable && !this.activeStarted) {
      this.pending.unshift(this.activeOperation);
      this.activeOperation = undefined;
    }
    const waiting = this.pending;
    this.pending = waiting.filter(operation => operation.pausable);
    waiting.filter(operation => !operation.pausable).forEach(operation => operation.settle());
    this.setPaused(true);
  }

  /** Send what an interrupt paused, in order. */
  resume(): void {
    if (this.closed) return;
    this.setPaused(false);
    this.drain();
  }

  /** The conversation has ended before what a person queued. It stays for them to take back, and never runs. */
  leaveUnsent(): void {
    for (const operation of this.pending) {
      if (!operation.pausable) continue;
      operation.input = { ...operation.input, status: 'not_sent' };
      operation.settle();
    }
    this.publish();
  }

  private setPaused(paused: boolean): void {
    if (!paused) this.editingPaused = false;
    for (const operation of this.pending) {
      const { id, text, status } = operation.input;
      if (status === 'not_sent') continue;
      operation.input = { id, text, ...(paused && { status: 'paused' as const }) };
    }
    this.publish();
  }

  private next(): number { return this.pending.findIndex(operation => !operation.input.status); }

  /** Called after the entire turn has settled, including cleanup and persistence. */
  drain = (): void => {
    if (this.closed || this.isExecuting() || this.isBusy()) return;
    const index = this.next();
    if (index < 0) return;
    const [operation] = this.pending.splice(index, 1) as [PendingOperation];
    this.active = true;
    const controller = new AbortController();
    this.activeController = controller;
    this.activeOperation = operation;
    this.activeStarted = false;
    // A subscriber can synchronously stop the turn as soon as the row disappears.
    // Publish only after the operation can be canceled or put back.
    this.publish();
    // Give the previous turn's caller a chance to finish publication and release.
    void new Promise<void>(resolve => setImmediate(resolve))
      .then(() => {
        if (controller.signal.aborted) return;
        this.activeStarted = true;
        return operation.execute(operation.input.text, controller.signal);
      })
      .then(() => undefined, (error: unknown) => error)
      .then(error => {
        // An interrupt before it began has put it back in the queue.
        if (this.activeOperation === operation) operation.settle(error);
        // The person has moved on from what they interrupted.
        if (!operation.internal && !controller.signal.aborted) this.setPaused(false);
        this.active = false;
        this.activeController = undefined;
        this.activeOperation = undefined;
        this.listeners.forEach(listener => listener());
        this.drain();
      });
  };

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.activeController?.abort();
    this.beside.forEach(controller => controller.abort());
    const undelivered = this.pending.splice(0);
    if (this.activeOperation && !this.activeStarted) undelivered.unshift(this.activeOperation);
    this.snapshot = undelivered.filter(operation => !operation.internal).map(operation => ({ ...operation.input, status: 'not_sent' }));
    undelivered.forEach(operation => operation.settle());
    this.listeners.forEach(listener => listener());
  }

  private publish(): void {
    // Only human follow-ups belong in the queue that is shown.
    this.snapshot = this.pending.filter(operation => !operation.internal).map(operation => operation.input);
    this.listeners.forEach(listener => listener());
  }
}
