/** Single source for how a finished tool call maps to a displayed status. */
import type { ErrorType, ToolStatus } from '../types/index.js';

/** Status of a call that has just ended, from its result. */
export function toolEndStatus(success: boolean, errorType?: ErrorType): ToolStatus {
  if (success) return 'success';
  return errorType === 'permission_pending' ? 'awaiting_user' : 'error';
}

const FINISHED: ReadonlySet<ToolStatus> = new Set(['success', 'error', 'cancelled', 'awaiting_user']);

/** Whether a call has ended, so it no longer belongs with the running ones. */
export function isFinishedToolStatus(status: ToolStatus): boolean {
  return FINISHED.has(status);
}
