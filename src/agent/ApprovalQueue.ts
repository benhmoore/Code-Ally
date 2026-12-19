import { API_TIMEOUTS } from '../config/constants.js';
import path from 'node:path';
import type { ToolCall, ToolResult } from '../types/index.js';
import { createStructuredError } from '../utils/errorUtils.js';
import { permissionSignature } from './TrustManager.js';

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

export interface ApprovalGate {
  signal: AbortSignal;
  onPrompt: (requestId: string, args: Record<string, unknown>, readOnly: boolean) => void;
  beforeExecution: () => Promise<void>;
  deferred: boolean;
}

interface Pending {
  call: ToolCall;
  args: Record<string, unknown>;
  requestId: string;
  controller: AbortController;
  ready: boolean;
  approved: boolean;
  readOnly: boolean;
  reminderDue: boolean;
  timer: NodeJS.Timeout;
  resume: () => void;
  outcome: Promise<{ result: ToolResult } | { error: unknown }>;
}

function fileTarget(name: string, args: Record<string, unknown>) {
  return ['write', 'apply-patch', 'edit'].includes(name) && typeof args.file_path === 'string'
    ? path.resolve(args.file_path)
    : undefined;
}

const guidance =
  'The original request is still open. It has NOT run. Continue only independent work. Do not repeat it, assume success, or work around approval. If nothing independent remains, return a brief progress update without tool calls. Ally will wait and deliver the outcome automatically.';

/** One per orchestrator. A prompt suspends the original invocation, including
 * its prepared preview and journal lease. Only the owning turn can resume it. */
export class ApprovalQueue {
  private readonly pending = new Set<Pending>();
  private changed = latch<void>();
  private readonly denied = new Set<string>();
  private readonly bySignature = new Set<string>();
  private waitRequested = false;
  private cleanup = Promise.resolve();

  constructor(private phase: (requestId: string, phase: 'waiting' | 'working' | 'reconsidering') => void) {}

  get size() {
    return this.pending.size;
  }

  takeReminder() {
    if (!this.size) return '';
    const ids = [...this.pending].map(
      ({ call, approved }) =>
        call.function.name + ' (' + call.id + ')' + (approved ? ' approved, waiting for earlier calls' : '')
    );
    const overdue = [...this.pending].filter(item => item.reminderDue && !item.ready);
    for (const item of overdue) {
      item.reminderDue = false;
      this.phase(item.requestId, 'reconsidering');
    }
    const notice = overdue.length
      ? 'The user has not responded for two minutes to: ' +
        overdue.map(item => item.call.id).join(', ') +
        '. Reconsider safe alternatives that leave the requested action untouched. '
      : '';
    return notice + 'Pending operations: ' + ids.join(', ') + '. ' + guidance;
  }

  private wake() {
    this.changed.resolve();
    this.changed = latch<void>();
  }

  // A second preview of the same file would be based on stale state.
  hasPendingEdit(call: ToolCall, args: Record<string, unknown>) {
    const target = fileTarget(call.function.name, args)?.toLowerCase();
    return (
      !!target &&
      [...this.pending].some(item => fileTarget(item.call.function.name, item.args)?.toLowerCase() === target)
    );
  }

  // Asking for a decision is safe even when execution needs to wait.
  // Only reads and edits to separate files can overtake older calls.
  independent(call: ToolCall, args: Record<string, unknown>, readOnly: boolean, before?: Pending) {
    if (call.function.name === 'agent') readOnly = args.read_only === true;
    if (readOnly) return true;
    const target = fileTarget(call.function.name, args);
    for (const item of this.pending) {
      if (item === before) break;
      const other = fileTarget(item.call.function.name, item.args);
      if (!target || !other || target.toLowerCase() === other.toLowerCase()) return false;
    }
    return true;
  }

  blocked(call: ToolCall) {
    const result = createStructuredError(
      'Skipped while another operation awaits approval.',
      'approval_conflict',
      call.function.name
    );
    result.system_reminder = 'This skipped call is not queued. Reassess it after the original outcome. ' + guidance;
    return result;
  }

  afterBatch(results: ToolResult[]) {
    this.waitRequested = !!this.size && results.length > 0 && results.every(r => r.error_type === 'approval_conflict');
  }

  previousDecision(call: ToolCall) {
    const signature = permissionSignature(call.function.name, call.function.arguments);
    if (this.denied.has(signature))
      return createStructuredError(
        'The user denied this operation. Do not retry it.',
        'permission_denied',
        call.function.name
      );
    if (this.bySignature.has(signature)) return this.blocked(call);
    return undefined;
  }

  async run(call: ToolCall, execute: (gate: ApprovalGate) => Promise<ToolResult>): Promise<ToolResult> {
    const parked = latch<ToolResult>();
    const resume = latch<void>();
    const controller = new AbortController();
    let entry: Pending | undefined;
    const ready = () => {
      if (entry && !entry.ready) {
        clearTimeout(entry.timer);
        entry.ready = true;
        this.wake();
      }
    };
    const gate: ApprovalGate = {
      signal: controller.signal,
      deferred: false,
      onPrompt: (requestId, args, readOnly) => {
        gate.deferred = true;
        this.bySignature.add(permissionSignature(call.function.name, call.function.arguments));
        // Wake an idle turn once. A busy turn consumes the same reminder
        // on its next model request. Neither case detaches the original waiter.
        const timer = setTimeout(() => {
          if (!entry || entry.ready || !this.pending.has(entry)) return;
          entry.reminderDue = true;
          this.wake();
        }, API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
        entry = {
          call,
          requestId,
          args,
          controller,
          timer,
          reminderDue: false,
          ready: false,
          approved: false,
          readOnly,
          resume: () => resume.resolve(),
          outcome,
        };
        this.pending.add(entry);
        const result = createStructuredError('Awaiting user approval.', 'permission_pending', call.function.name);
        result.approvalRequest = requestId;
        result.system_reminder = guidance;
        parked.resolve(result);
      },
      beforeExecution: async () => {
        if (!entry) return;
        entry.approved = true;
        ready();
        await resume.promise;
        controller.signal.throwIfAborted();
      },
    };
    // Start in a microtask so even a synchronous prompt can capture outcome.
    const outcome = Promise.resolve()
      .then(() => execute(gate))
      .then(
        result => ({ result }),
        error => ({ error })
      );
    const finished = outcome.then(value => {
      ready();

      if ('error' in value) throw value.error;
      return value.result;
    });
    return Promise.race([parked.promise, finished]);
  }

  async drain(
    wait: boolean,
    signal: AbortSignal | undefined,
    deliver: (call: ToolCall, result: ToolResult) => Promise<void>
  ) {
    const shouldWait = wait || this.waitRequested;
    this.waitRequested = false;
    const wake = () => this.wake();
    signal?.addEventListener('abort', wake, { once: true });
    let delivered = false;
    try {
      while (this.size && !signal?.aborted) {
        // Denials have no effects and can be delivered immediately.
        const next = [...this.pending].find(
          item => item.ready && (!item.approved || this.independent(item.call, item.args, item.readOnly, item))
        );
        if (!next) {
          if ([...this.pending].some(item => item.reminderDue)) return true;
          if (!shouldWait || delivered) break;
          const changed = this.changed.promise;
          for (const item of this.pending) if (!item.ready) this.phase(item.requestId, 'waiting');
          await changed;
          for (const item of this.pending) if (!item.ready) this.phase(item.requestId, 'working');
          continue;
        }
        this.pending.delete(next);
        const signature = permissionSignature(next.call.function.name, next.call.function.arguments);
        this.bySignature.delete(signature);
        next.resume();
        const value = await next.outcome;
        if ('error' in value) throw value.error;
        if (value.result.error_type === 'permission_denied') this.denied.add(signature);
        await deliver(next.call, value.result);
        delivered = true;
      }
    } finally {
      signal?.removeEventListener('abort', wake);
    }
    return delivered;
  }

  async cancel() {
    const items = [...this.pending];
    this.pending.clear();
    this.bySignature.clear();
    this.denied.clear();
    this.waitRequested = false;
    for (const item of items) {
      clearTimeout(item.timer);
      item.controller.abort();
      item.resume();
    }
    this.wake();
    this.cleanup = Promise.all([this.cleanup, ...items.map(item => item.outcome)]).then(() => {});
    await this.cleanup;
  }
}
