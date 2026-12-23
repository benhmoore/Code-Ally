import type { Message } from '../types/index.js';
import type { ConversationCheckpointV1, ProviderCheckpointState } from '../agent/compaction/types.js';
import type { ConversationViewStore, ConversationViewSnapshot } from './ConversationViewStore.js';
import type { ConversationInputQueue, PendingConversationInput } from './ConversationInputQueue.js';

export interface SessionResumeState {
  messages: Message[];
  transcript?: Message[];
  checkpoint?: ConversationCheckpointV1 | null;
  providerState?: ProviderCheckpointState;
  canonicalMessages?: Message[];
}
export interface SessionSnapshot extends ConversationViewSnapshot {
  pendingInputs: readonly PendingConversationInput[];
  /** Work was cancelled and has not stopped yet. */
  isCancelling: boolean;
}
export type SubmissionResult<T> = { kind: 'steered' } | { kind: 'completed'; value: T } | { kind: 'not_sent' };
export interface SessionRuntimeDependencies {
  view: ConversationViewStore;
  input: ConversationInputQueue;
  isProcessing: () => boolean;
  /** Whether `cancel` has something to stop: a turn, or a compaction between turns. */
  isInterruptible: () => boolean;
  steer: (text: string) => boolean;
  execute: (text: string, images?: string[]) => Promise<string>;
  cancel: () => void;
  resume: (state: SessionResumeState) => void;
  close: () => Promise<void>;
}

/** Frontend-neutral admission, observation and lifecycle for one conversation. */
export class SessionRuntime {
  private snapshot: SessionSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribes: Array<() => void>;
  private cancelling = false;
  private closed = false;
  private disposed = false;
  private viewVersion?: ConversationViewSnapshot;
  private inputVersion?: readonly PendingConversationInput[];
  private closePromise?: Promise<void>;
  private idleMutation?: Promise<void>;

  constructor(private readonly deps: SessionRuntimeDependencies) {
    this.snapshot = this.readSnapshot();
    this.unsubscribes = [deps.view.subscribe(this.refresh), deps.input.subscribe(this.refresh)];
  }

  private readSnapshot(): SessionSnapshot {
    this.viewVersion = this.deps.view.getSnapshot();
    this.inputVersion = this.deps.input.getSnapshot();
    this.cancelling &&= this.isRunning();
    return { ...this.viewVersion, pendingInputs: this.inputVersion, isCancelling: this.cancelling };
  }
  /** Publish the current state. The owner calls it when work ends without a view or queue change. */
  refresh = (): void => {
    if (this.disposed) return;
    this.snapshot = this.readSnapshot();
    this.listeners.forEach(listener => listener());
  };
  getSnapshot = (): SessionSnapshot => {
    if (!this.disposed && (this.viewVersion !== this.deps.view.getSnapshot()
      || this.inputVersion !== this.deps.input.getSnapshot())) this.snapshot = this.readSnapshot();
    return this.snapshot;
  };
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  addDisplayMessage = (message: Message): void => { if (!this.closed) this.deps.view.addDisplayMessage(message); };

  setContextUsage = (percentage: number): void => { if (!this.closed) this.deps.view.setContextUsage(percentage); };
  toggleToolCallExpanded = (id: string): void => { if (!this.closed) this.deps.view.toggleToolCallExpanded(id); };
  setToolCallsExpanded = (expanded: boolean): void => { if (!this.closed) this.deps.view.setToolCallsExpanded(expanded); };

  /** A frontend may include preparation and result publication in the owned turn. */
  async submit<T = string>(text: string, options: {
    mode?: 'auto' | 'follow_up' | 'internal';
    images?: string[];
    /** Keep it after an interrupt until `resumePending`. Without it, an interrupt discards what waits. */
    pausable?: boolean;
    execute?: (text: string, signal: AbortSignal) => Promise<T>;
  } = {}): Promise<SubmissionResult<T>> {
    if (this.closed) throw new Error('Session is closed');
    if (!text.trim()) return { kind: 'not_sent' };
    // Steering currently accepts text only. Attachments must remain an owned
    // follow-up so active-turn admission cannot silently discard them.
    const images = options.images?.slice();
    const execute = options.execute;
    if (!this.idleMutation && (!options.mode || options.mode === 'auto') && !images?.length && this.deps.steer(text)) return { kind: 'steered' };
    let result: SubmissionResult<T> = { kind: 'not_sent' };
    await this.deps.input.enqueue(text, async (input, signal) => {
      if (signal.aborted) return;
      const value = execute
        ? await execute(input, signal)
        : await this.deps.execute(input, images) as T;
      result = { kind: 'completed', value };
    }, { internal: options.mode === 'internal', pausable: options.pausable });
    return result;
  }

  /** Run something the user asked for themselves, next to a turn if there is one. */
  runBeside(execute: (signal: AbortSignal) => Promise<void>): Promise<void> { return this.deps.input.runBeside(execute); }

  /** Whether there is work to cancel, including a submission that is about to start. */
  isRunning(): boolean { return this.deps.isInterruptible() || this.deps.input.isExecuting(); }

  cancel(): void {
    if (this.closed) return;
    this.cancelling = this.isRunning();
    this.deps.input.interrupt();
    if (this.deps.isInterruptible()) this.deps.cancel();
    this.refresh();
  }
  /** Send what an interrupt paused. */
  resumePending(): void { this.deps.input.resume(); }
  editPending(id: string, text: string): boolean { return this.deps.input.edit(id, text); }
  removePending(id: string): PendingConversationInput | undefined { return this.deps.input.remove(id); }
  whenIdle(): Promise<void> { return this.deps.input.whenIdle(); }

  resume(state: SessionResumeState): void {
    if (this.closed) throw new Error('Session is closed');
    if (this.deps.isProcessing() || this.deps.input.isExecuting() || this.deps.input.hasPending()) {
      throw new Error('Wait for active and queued work to finish before resuming another conversation');
    }
    this.deps.resume(structuredClone(state));
    this.refresh();
  }

  /** Own the complete session/patch rebind while new input waits in the normal queue. */
  async withIdleMutation<T>(operation: (resume: (state: SessionResumeState) => void) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Session is closed');
    if (this.deps.isProcessing()) throw new Error('Wait for active and queued work to finish before changing conversation state');
    const releaseInput = this.deps.input.holdWhileIdle();
    let settle!: () => void;
    const completion = new Promise<void>(resolve => { settle = resolve; });
    this.idleMutation = completion;
    let owned = true;
    const resume = (state: SessionResumeState) => {
      if (!owned) throw new Error('Conversation mutation has ended');
      this.deps.resume(structuredClone(state));
      this.refresh();
    };
    try { return await operation(resume); }
    finally {
      owned = false;
      this.idleMutation = undefined;
      releaseInput();
      settle();
    }
  }

  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= (async () => {
      // Drop queued submissions immediately; an admitted restore must finish or
      // roll back before its resources are closed.
      this.deps.input.close();
      await this.idleMutation;
      await this.deps.close();
    })().finally(() => this.dispose());
    return this.closePromise;
  }

  /** Release frontend observers when the underlying owner is disposed or reused. */
  dispose(): void {
    this.getSnapshot();
    this.disposed = true;
    this.closed = true;
    this.unsubscribes.forEach(unsubscribe => unsubscribe());
    this.listeners.clear();
  }
}
