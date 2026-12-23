/**
 * BackgroundTaskRegistry - unified front door for waiting on / watching tasks
 *
 * Presents a single BackgroundTask abstraction over three kinds of long-running
 * work so the `wait` and `watch` tools (and the fleet) can target them
 * uniformly:
 *   - 'agent'   : backgrounded sub-agents (BackgroundAgentManager)
 *   - 'shell'   : backgrounded bash processes (BashProcessManager)
 *   - 'watcher' : a polled condition (file exists, HTTP 200, shell predicate)
 *
 * Agents and shells are read through adapters (no duplication of their state).
 * Watchers are owned natively here (the registry runs their poll loops).
 *
 * Tasks flagged `watched` auto-wake the main agent when they complete while it
 * is idle (handled by the UI's wake coordinator subscribing to completion
 * events). The registry only tracks the watched set + emits BACKGROUND_TASK_COMPLETE.
 */

import { agentArrival, BackgroundAgentManager, type BackgroundAgentTask } from './BackgroundAgentManager.js';
import { BashProcessManager, processOutcome } from './BashProcessManager.js';
import { ActivityStream } from './ActivityStream.js';
import { ActivityEventType, type ConversationArrival } from '../types/index.js';
import { logger } from './Logger.js';

export type BackgroundTaskKind = 'agent' | 'shell' | 'watcher';
export type BackgroundTaskStatus = 'running' | 'done' | 'error' | 'cancelled';

export class MissingBackgroundTasksError extends Error {
  constructor(readonly taskIds: readonly string[]) {
    super(`Background task state is unavailable: ${taskIds.join(', ')}`);
    this.name = 'MissingBackgroundTasksError';
  }
}

export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  ownerId?: string;
  /** Human-readable label: agent type / shell command / watcher description */
  label: string;
  status: BackgroundTaskStatus;
  startTime: number;
  endTime: number | null;
  /** Final result/output text when settled (best-effort by kind) */
  result: string | null;
  error: string | null;
  /** Whether completion should auto-wake the idle main agent */
  watched: boolean;
  /** Whether durable completion must wait for settlement and result delivery */
  blocksCompletion: boolean;
  /** A settled result remains pending independently of auto-wake preferences. */
  resultPending: boolean;
}

interface WatcherTask {
  id: string;
  label: string;
  status: BackgroundTaskStatus;
  startTime: number;
  endTime: number | null;
  result: string | null;
  error: string | null;
  blocksCompletion: boolean;
  resultDelivered: boolean;
  cancel: () => void;
  settled: Promise<void>;
}

export interface WatcherSpec {
  /** Human-readable description, e.g. 'file exists: /tmp/done' */
  description: string;
  intervalMs: number;
  timeoutMs: number;
  /** Auto-wake the idle main agent when satisfied */
  watched: boolean;
  /** Predicate evaluated serially; must settle and clean up when aborted. */
  check: (signal: AbortSignal) => Promise<boolean>;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

const COMPLETION_EVENTS: ReadonlySet<ActivityEventType> = new Set([
  ActivityEventType.AGENT_BACKGROUND_COMPLETE,
  ActivityEventType.BACKGROUND_PROCESS_EXIT,
  ActivityEventType.BACKGROUND_TASK_COMPLETE,
]);

export class BackgroundTaskRegistry {
  private readonly watchers = new Map<string, WatcherTask>();
  /** Task ids whose completion should auto-wake the idle main agent. */
  private readonly watchedIds = new Set<string>();

  constructor(
    private readonly agentManager: BackgroundAgentManager,
    private readonly bashManager: BashProcessManager,
    private readonly activityStream: ActivityStream,
  ) {}

  /** Flag an existing task (agent/shell) so its completion auto-wakes the main agent. */
  markWatched(id: string): void {
    this.watchedIds.add(id);
  }

  isWatched(id: string): boolean {
    return this.watchedIds.has(id);
  }

  /** Stop auto-waking on a task (called after it has woken the main agent once). */
  clearWatched(id: string): void {
    this.watchedIds.delete(id);
  }

  /** Unified view of all known tasks (agents + shells + watchers). */
  list(): BackgroundTask[] {
    const tasks: BackgroundTask[] = [];

    for (const t of this.agentManager.listTasks()) {
      tasks.push({
        id: t.id,
        kind: 'agent',
        ownerId: t.ownerId,
        label: t.agentType,
        status: t.status,
        startTime: t.startTime,
        endTime: t.endTime,
        result: t.result,
        error: t.error,
        watched: this.watchedIds.has(t.id),
        blocksCompletion: true,
        resultPending: t.status !== 'running' && !t.consumed && !t.deliveryPending,
      });
    }

    for (const p of this.bashManager.listProcesses()) {
      const outcome = processOutcome(p);
      tasks.push({
        id: p.id,
        kind: 'shell',
        ownerId: p.ownerId,
        label: p.command,
        status: outcome.status,
        startTime: p.startTime,
        endTime: p.exitTime,
        result: null,
        error: outcome.status === 'running' ? null : outcome.error ?? null,
        watched: this.watchedIds.has(p.id),
        blocksCompletion: p.blocksCompletion,
        resultPending: p.status === 'exited' && !this.bashManager.isResultAcknowledged(p.id),
      });
    }

    for (const w of this.watchers.values()) {
      tasks.push({
        id: w.id,
        kind: 'watcher',
        label: w.label,
        status: w.status,
        startTime: w.startTime,
        endTime: w.endTime,
        result: w.result,
        error: w.error,
        watched: this.watchedIds.has(w.id),
        blocksCompletion: w.blocksCompletion,
        resultPending: w.status !== 'running' && !w.resultDelivered,
      });
    }

    return tasks;
  }

  get(id: string): BackgroundTask | undefined {
    return this.list().find((t) => t.id === id);
  }

  /** Materialize output only for delivery, not on every status poll. */
  getResult(id: string): BackgroundTask | undefined {
    const task = this.get(id);
    return task ? this.withOutput(task) : undefined;
  }

  /** What a conversation says when it is told that a task has ended. */
  arrivalOf({ id, kind, status, label }: BackgroundTask): ConversationArrival {
    const agent = kind === 'agent' ? this.agentManager.findTask(id) : undefined;
    return agent ? agentArrival(agent) : {
      kind: 'arrival', from: kind === 'shell' ? 'command' : kind === 'agent' ? 'agent' : 'watch',
      subject: (kind === 'shell' && this.bashManager.getProcess(id)?.description) || label,
      ...(status !== 'running' && { status }),
    };
  }

  private withOutput(task: BackgroundTask): BackgroundTask {
    if (task.kind !== 'shell' || task.status === 'running') return task;
    const process = this.bashManager.getProcess(task.id);
    if (!process) throw new MissingBackgroundTasksError([task.id]);
    return { ...task, result: process.outputBuffer.getLines().join('\n') || null };
  }

  /**
   * A synchronous consumer already received these settled results (for
   * example, through `wait`). Prevent the passive delivery path from injecting
   * the same agent output again on a later tool call.
   */
  acknowledgeResults(tasks: readonly BackgroundTask[]): void {
    const settledAgentIds = tasks
      .filter((task) => task.kind === 'agent' && task.status !== 'running')
      .map((task) => task.id);
    this.agentManager.acknowledgeCompletedResults(settledAgentIds);
    const settledShellIds = tasks.filter(task => task.kind === 'shell' && task.status !== 'running').map(task => task.id);
    if (settledShellIds.length) this.bashManager.acknowledgeCompletedResults(settledShellIds);
    for (const task of tasks) {
      if (task.status !== 'running') {
        const watcher = this.watchers.get(task.id);
        if (watcher) watcher.resultDelivered = true;
        this.clearWatched(task.id);
      }
    }
  }

  /**
   * Deliver every newly-settled background agent exactly once.
   *
   * Consumption and wake acknowledgement are one lifecycle transition. Keeping
   * them together prevents a completed result from being marked consumed while
   * a stale UI wake remains queued, which could otherwise race durable
   * completion and restart an already-completed objective.
   */
  drainCompletedAgentResults(ownerId?: string): BackgroundAgentTask[] {
    const tasks = this.agentManager.drainCompletedResults(ownerId);
    for (const task of tasks) this.clearWatched(task.id);
    return tasks;
  }

  /**
   * Wait for tasks and take delivery of whatever settled. Each result reaches
   * its owner once: while the wait is on, its agents do not report on their
   * own, and anything still running afterwards reports as usual.
   *
   * 'all' means the caller's own work. A delegated agent is itself a task here
   * and must not wait for its own completion or collect a sibling's report.
   */
  async join(
    target: string[] | 'all',
    opts: { timeoutMs: number; pollMs?: number; signal?: AbortSignal; ownerId?: string },
  ): Promise<BackgroundTask[]> {
    const ids = target === 'all'
      ? this.list()
        .filter(task => task.ownerId === undefined || opts.ownerId === undefined || task.ownerId === opts.ownerId)
        .filter(task => task.status === 'running' || task.resultPending)
        .map(task => task.id)
      : [...new Set(target.map(id => this.agentManager.findTask(id)?.id ?? id))];
    const release = this.agentManager.claimDelivery(ids);
    try {
      const tasks = await this.waitFor(ids, opts);
      this.acknowledgeResults(tasks);
      return tasks;
    } finally {
      release();
    }
  }

  /** Resolve on the next completion anywhere in the session, or after `ms`. */
  private async nextCompletion(ms: number, signal?: AbortSignal): Promise<void> {
    const completed = new AbortController();
    const stop = this.activityStream.observeTree(event => {
      if (COMPLETION_EVENTS.has(event.type)) completed.abort();
    });
    try {
      await abortableDelay(ms, signal ? AbortSignal.any([signal, completed.signal]) : completed.signal);
    } finally {
      stop();
    }
  }

  /**
   * Block until the target tasks settle (status !== 'running'), the timeout
   * elapses, or the abort signal fires. Uniform across kinds: completion events
   * prompt a status check, and a slow poll covers changes that emit none.
   *
   * @returns the final BackgroundTask views for the targets
   */
  async waitFor(
    ids: readonly string[],
    opts: { timeoutMs: number; pollMs?: number; signal?: AbortSignal },
  ): Promise<BackgroundTask[]> {
    // Completion events end the wait immediately; this low-frequency fallback
    // covers adapters whose state changes without an event while avoiding
    // hundreds of thousands of polls during multi-day waits.
    const pollMs = opts.pollMs ?? 5000;
    // Duration budgets use a monotonic clock; wall time is only for timestamps.
    const deadline = performance.now() + opts.timeoutMs;
    while (true) {
      const tasks: BackgroundTask[] = [];
      const missing: string[] = [];
      for (const id of ids) {
        const task = this.get(id);
        if (task) tasks.push(task);
        else missing.push(id);
      }
      // Disappearance is not completion. Return only a snapshot that accounts
      // for every requested dependency, including at timeout or interruption.
      if (missing.length) throw new MissingBackgroundTasksError(missing);
      if (tasks.every(task => task.status !== 'running') || performance.now() >= deadline || opts.signal?.aborted) {
        return tasks.map(task => this.withOutput(task));
      }
      await this.nextCompletion(Math.min(pollMs, Math.max(1, deadline - performance.now())), opts.signal);
    }
  }

  /**
   * Start a condition watcher. Returns immediately with its task view; the poll
   * loop runs in the background and marks the task done when the predicate is
   * satisfied (or error on timeout). Emits BACKGROUND_TASK_COMPLETE on settle.
   */
  createWatcher(spec: WatcherSpec): BackgroundTask {
    const id = `watch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let cancelled = false;
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const task: WatcherTask = {
      id,
      label: spec.description,
      status: 'running',
      startTime: Date.now(),
      endTime: null,
      result: null,
      error: null,
      blocksCompletion: spec.watched,
      resultDelivered: false,
      cancel: () => { cancelled = true; controller.abort(); },
      settled,
    };
    this.watchers.set(id, task);
    if (spec.watched) this.watchedIds.add(id);

    void (async () => {
      const deadline = performance.now() + spec.timeoutMs;
      while (!cancelled && performance.now() < deadline) {
        const remaining = Math.max(1, deadline - performance.now());
        const checkTimeoutMs = Math.min(remaining, Math.max(1_000, Math.min(30_000, spec.intervalMs)));
        const checkController = new AbortController();
        const forwardAbort = () => checkController.abort();
        controller.signal.addEventListener('abort', forwardAbort, { once: true });
        const checkTimer = setTimeout(() => checkController.abort(), checkTimeoutMs);
        try {
          const satisfied = await spec.check(checkController.signal);
          // Cancellation/deadlines revoke this check's authority to satisfy the
          // watcher, even if the predicate completes successfully during cleanup.
          // Await cleanup rather than detaching work and overlapping future polls.
          if (satisfied && !checkController.signal.aborted && performance.now() < deadline) {
            task.status = 'done';
            task.result = `Condition satisfied: ${spec.description}`;
            break;
          }
        } catch (error) {
          // Transient check failures are non-fatal; keep polling until timeout.
          logger.debug(`[BackgroundTaskRegistry] watcher ${id} check error:`, error);
        } finally {
          clearTimeout(checkTimer);
          controller.signal.removeEventListener('abort', forwardAbort);
        }
        await abortableDelay(Math.min(spec.intervalMs, Math.max(0, deadline - performance.now())), controller.signal);
      }
      if (task.status === 'running') {
        if (cancelled) {
          task.status = 'cancelled';
          task.error = 'Watcher cancelled';
        } else {
          task.status = 'error';
          task.error = `Timed out waiting for: ${spec.description}`;
        }
      }
      task.endTime = Date.now();
      try {
        this.activityStream.emit({
          id,
          type: ActivityEventType.BACKGROUND_TASK_COMPLETE,
          timestamp: Date.now(),
          data: { taskId: id, kind: 'watcher', status: task.status, result: task.result, error: task.error, watched: spec.watched },
        });
      } finally {
        settle();
      }
    })();

    return this.get(id)!;
  }

  /** Cancel a watcher (no-op for agents/shells — use their own cancel paths). */
  cancelWatcher(id: string): boolean {
    const w = this.watchers.get(id);
    if (!w) return false;
    w.cancel();
    return true;
  }

  /** Drop settled watchers older than the retention window (housekeeping). */
  pruneWatchers(retentionMs: number): void {
    const now = Date.now();
    for (const [id, w] of this.watchers.entries()) {
      if (w.status !== 'running' && (!w.blocksCompletion || w.resultDelivered)
        && w.endTime != null && now - w.endTime > retentionMs) {
        this.watchers.delete(id);
        this.watchedIds.delete(id);
      }
    }
  }

  /** Cancel all owned watchers and await their poll/check cleanup. */
  async shutdown(): Promise<void> {
    const running = Array.from(this.watchers.values()).filter((w) => w.status === 'running');
    for (const watcher of running) watcher.cancel();
    await Promise.allSettled(running.map((watcher) => watcher.settled));
    this.watchers.clear();
    this.watchedIds.clear();
  }
}
