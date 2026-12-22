import { API_TIMEOUTS } from '../config/constants.js';
import path from 'node:path';
import type { FunctionDefinition, ToolCall, ToolResult } from '../types/index.js';
import { createStructuredError } from '../utils/errorUtils.js';
import { editTargets } from '../utils/editTargets.js';
import { permissionSignature } from './TrustManager.js';

export const CANCEL_APPROVAL = 'cancel-approval';

// A turn-local control, never registered on a shared ToolManager.
export const cancelApprovalDefinition: FunctionDefinition = {
  type: 'function',
  function: {
    name: CANCEL_APPROVAL,
    description:
      'Withdraw your own queued operation when it is no longer needed. Cannot stop a running tool. Reassess dependent work afterward.',
    parameters: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Exact approval request ID from the pending operations list.' },
        reason: { type: 'string', description: 'Explain why this operation is no longer needed in 1–500 characters.' },
      },
      required: ['request_id', 'reason'],
      additionalProperties: false,
    },
  },
};

export class ApprovalWithdrawn extends Error {}

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

export interface ApprovalGate {
  signal: AbortSignal;
  onPrompt: (requestId: string, args: Record<string, unknown>, readOnly: boolean, reason?: string) => void;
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
  /** Files edited while this waited, reported with its result. */
  editedMeanwhile: Set<string>;
  timer: NodeJS.Timeout;
  resume: () => void;
  outcome: Promise<{ result: ToolResult } | { error: unknown }>;
}

const resolvedTargets = (call: ToolCall, args: Record<string, unknown>) =>
  editTargets(call.function.name, args).map(target => path.resolve(target));

function shareFile(left: readonly string[], right: readonly string[]) {
  const names = new Set(left.map(target => target.toLowerCase()));
  return right.some(target => names.has(target.toLowerCase()));
}

/**
 * Whether a waiting call names the file, one of its folders or the workspace,
 * so that editing the file first would change what was approved. A command such
 * as a test run uses files without naming them; the edits it then sees are
 * reported with its result instead.
 */
function usesFile(args: Record<string, unknown>, target: string): boolean {
  const text = Object.values(args).map(value => typeof value === 'string' ? value : JSON.stringify(value) ?? '').join('\n').toLowerCase();
  // Git acts on the whole working tree without naming files.
  if (/(?:^|[\s;&|(/])git(?:\s|$)/m.test(text)) return true;
  const words = new Set(text.split(/[\s'"`;&|<>(){}=,:]+/).map(word => {
    // A glob stands for the folder it searches.
    const wildcard = word.search(/[*?[]/);
    return path.normalize(wildcard < 0 ? word || '\0' : word.slice(0, word.lastIndexOf('/', wildcard) + 1) || '.').replace(/(?<=.)\/$/, '');
  }));
  const file = target.toLowerCase();
  const root = process.cwd().toLowerCase();
  if (text.includes(path.basename(file))) return true;
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    if (words.has(folder) || words.has(path.relative(root, folder) || '.')) return true;
    if (folder === path.dirname(folder)) return false;
  }
}

const guidance =
  'Pending calls have not run. Do not repeat or bypass them. Continue reads, task tracking and edits to files the pending calls do not use. Hold edits that a pending command should not include. Withdraw obsolete calls with cancel-approval. Otherwise end the response without tool calls to wait for results.';

/** One per orchestrator. A prompt suspends the original invocation, including
 * its prepared preview and journal lease. Only the owning turn can resume it. */
export class ApprovalQueue {
  private readonly pending = new Set<Pending>();
  private changed = latch<void>();
  private readonly denied = new Set<string>();
  private readonly bySignature = new Set<string>();
  private waitRequested = false;
  private skippedWork = false;
  private cleanup = Promise.resolve();

  constructor(private phase: (requestId: string, phase: 'waiting' | 'working' | 'reconsidering') => void) {}

  get size() {
    return this.pending.size;
  }

  takeReminder() {
    if (!this.size) {
      if (!this.skippedWork) return '';
      this.skippedWork = false;
      return 'The approval queue is clear. Calls skipped due to approval_conflict never ran. Reassess unfinished work against the latest results and complete any remaining authorized steps. Respect denials.';
    }
    const ids = [...this.pending].map(
      ({ call, approved, requestId }) =>
        call.function.name +
        ' (call ' +
        call.id +
        ', request_id ' +
        requestId +
        ')' +
        (approved ? ' approved, waiting for earlier calls' : '')
    );
    const overdue = [...this.pending].filter(item => item.reminderDue && !item.ready);
    for (const item of overdue) {
      item.reminderDue = false;
      this.phase(item.requestId, 'reconsidering');
    }
    const notice = overdue.length
      ? 'The user has not responded for two minutes to: ' +
        overdue.map(item => item.call.id).join(', ') +
        '. Reconsider whether each outstanding request is still necessary. Withdraw obsolete requests with cancel-approval and consider safe alternatives. '
      : '';
    return notice + 'Pending operations: ' + ids.join(', ') + '. ' + guidance;
  }

  private wake() {
    this.changed.resolve();
    this.changed = latch<void>();
  }

  async withdraw(args: Record<string, unknown>): Promise<ToolResult> {
    const id = args?.request_id;
    const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
    if (
      typeof id !== 'string' ||
      !id ||
      !reason ||
      reason.length > 500 ||
      Object.keys(args).some(key => key !== 'request_id' && key !== 'reason')
    ) {
      return createStructuredError(
        'Provide a request_id and a reason of 1–500 characters.',
        'validation_error',
        CANCEL_APPROVAL
      );
    }
    const entries = [...this.pending];
    const target = entries.find(item => item.requestId === id);
    if (!target || target.controller.signal.aborted || (target.ready && !target.approved)) {
      return createStructuredError('No matching queued approval in this turn.', 'validation_error', CANCEL_APPROVAL);
    }

    // The drain removes a call before permitting execution. Abort all affected
    // gates synchronously before awaiting any cleanup, including late answers.
    const affected = [
      target,
      ...entries
        .slice(entries.indexOf(target) + 1)
        .filter(item => item.approved && !this.canOvertake(item.call, item.args, item.readOnly, target)),
    ];
    for (const item of affected) {
      clearTimeout(item.timer);
      item.approved = false;
      const message =
        item === target
          ? 'Withdrawn by agent before execution. ' + reason
          : 'Earlier request ' + id + ' was withdrawn. Reassess this operation before requesting it again.';
      item.controller.abort(new ApprovalWithdrawn(message));
      item.resume();
    }
    await Promise.all(affected.map(item => item.outcome));
    const reassess = affected.slice(1).map(item => item.call.id);
    return {
      success: true,
      error: '',
      content:
        'Withdrew ' +
        target.call.function.name +
        ' (' +
        target.call.id +
        '). ' +
        reason +
        (reassess.length ? ' Reassess unexecuted calls: ' + reassess.join(', ') + '.' : ''),
    };
  }

  // A second preview of the same file would be based on stale state.
  hasPendingEdit(call: ToolCall, args: Record<string, unknown>) {
    const targets = resolvedTargets(call, args);
    return targets.length > 0 && [...this.pending].some(item =>
      !item.controller.signal.aborted && shareFile(targets, resolvedTargets(item.call, item.args))
    );
  }

  // Asking for a decision is safe even when execution needs to wait.
  // Only reads, state changes inside Ally and edits to files an older call does
  // not use can overtake it.
  independent(call: ToolCall, args: Record<string, unknown>, readOnly: boolean, before?: Pending) {
    for (const item of this.pending) {
      if (item === before) break;
      if (!item.controller.signal.aborted && !this.canOvertake(call, args, readOnly, item)) return false;
    }
    return true;
  }

  private canOvertake(call: ToolCall, args: Record<string, unknown>, readOnly: boolean, item: Pending) {
    if (call.function.name === 'agent') return args.read_only === true;
    if (readOnly) return true;
    const targets = resolvedTargets(call, args);
    if (!targets.length) return false;
    const others = resolvedTargets(item.call, item.args);
    return others.length ? !shareFile(targets, others) : !targets.some(target => usesFile(item.args, target));
  }

  blocked(call: ToolCall) {
    // A duplicate is already represented by its queued invocation.
    if (!this.bySignature.has(permissionSignature(call.function.name, call.function.arguments))) {
      this.skippedWork = true;
    }
    const result = createStructuredError(
      'Skipped while another operation awaits approval.',
      'approval_conflict',
      call.function.name
    );
    result.system_reminder = 'This skipped call is not queued. Reassess it after the original outcome.';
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
      onPrompt: (requestId, args, readOnly, reason) => {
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
          editedMeanwhile: new Set(),
          resume: () => resume.resolve(),
          outcome,
        };
        this.pending.add(entry);
        const why = reason?.replace(/\s+/g, ' ').trim().slice(0, 500);
        const result = createStructuredError(
          'Awaiting user approval.' + (why ? ' Reason: ' + why : ''), 'permission_pending', call.function.name);
        result.approvalRequest = requestId;
        parked.resolve(result);
      },
      beforeExecution: async () => {
        if (!entry) return;
        controller.signal.throwIfAborted();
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
        result => {
          if (result.success) {
            for (const target of resolvedTargets(call, entry?.args ?? call.function.arguments)) {
              for (const item of this.pending) item.editedMeanwhile.add(target);
            }
          }
          return { result };
        },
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
        if (next.approved && next.editedMeanwhile.size && !editTargets(next.call.function.name, next.args).length) {
          value.result.warning = [value.result.warning, 'Files edited after this was requested and before it ran: '
            + [...next.editedMeanwhile].map(target => path.relative(process.cwd(), target) || target).join(', ') + '.'].filter(Boolean).join(' ');
        }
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
    this.skippedWork = false;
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
