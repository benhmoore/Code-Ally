/** What the state of a tool call is, and what it is called wherever it is named. */
import type { ErrorType, ToolStatus } from '../types/index.js';

// Neither a pending receipt nor a skipped conflict represents execution.
export function isApprovalDelay(errorType?: ErrorType): boolean {
  return errorType === 'permission_pending' || errorType === 'approval_conflict';
}

/** Status of a call that has just ended, from its result. */
export function toolEndStatus(success: boolean, errorType?: ErrorType): ToolStatus {
  if (success) return 'success';
  if (errorType === 'permission_denied' || errorType === 'policy_denied') return 'denied';
  if (errorType === 'approval_conflict' || errorType === 'approval_cancelled'
    || errorType === 'interrupted' || errorType === 'form_cancelled') return 'cancelled';
  return errorType === 'permission_pending' ? 'awaiting_user' : 'error';
}

const FINISHED: ReadonlySet<ToolStatus> = new Set(['success', 'error', 'cancelled', 'denied']);

/** Whether a call has ended, so it no longer belongs with the running ones. */
export function isFinishedToolStatus(status: ToolStatus): boolean {
  return FINISHED.has(status);
}

const WORDS: Partial<Record<ToolStatus, string>> = {
  validating: 'Checking',
  scheduled: 'Queued',
  awaiting_user: 'Awaiting approval',
  denied: 'Denied',
  cancelled: 'Canceled',
};

/** Why it ended, where the reason has a word of its own. */
const REASONS: Partial<Record<ErrorType, string>> = {
  policy_denied: 'Policy denied',
  approval_cancelled: 'Withdrawn',
  approval_conflict: 'Skipped',
  interrupted: 'Interrupted',
};

/** Said beside the name of a call, where success or failure alone would leave a question. */
export function toolStatusWord(status: ToolStatus, errorType?: ErrorType): string | undefined {
  const reason = (status === 'denied' || status === 'cancelled') && errorType && REASONS[errorType];
  return reason || WORDS[status];
}
