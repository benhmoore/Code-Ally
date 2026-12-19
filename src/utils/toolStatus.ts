/** Single source for how a finished tool call maps to a displayed status. */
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
