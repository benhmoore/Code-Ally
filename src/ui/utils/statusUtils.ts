/**
 * UI utilities for tool status display
 */

import { UI_SYMBOLS } from '@config/uiSymbols.js';
import { UI_COLORS } from '../constants/colors.js';
import type { NoticeSeverity, ToolCallState, ToolStatus } from '../../types/index.js';

export type { ToolStatus };

/** Explain outcomes even when a collapsed call hides its details. */
export function getOutcomeLabel({ status, error_type }: ToolCallState): string | undefined {
  switch (status) {
    case 'awaiting_user': return 'Awaiting approval';
    case 'scheduled': return 'Queued';
    case 'denied': return error_type === 'policy_denied' ? 'Policy denied' : 'Denied';
    case 'cancelled':
      if (error_type === 'approval_cancelled') return 'Withdrawn';
      if (error_type === 'approval_conflict') return 'Skipped';
      return 'Canceled';
    default: return undefined;
  }
}

export function getNoticeColor(severity: NoticeSeverity = 'info'): string {
  if (severity === 'error') return UI_COLORS.ERROR;
  if (severity === 'warning') return UI_COLORS.WARNING;
  return UI_COLORS.TEXT_DIM;
}

/**
 * Get the color for a tool status
 *
 * @param status - The tool status
 * @returns Color name for the status
 */
export function getStatusColor(status: ToolStatus): string {
  switch (status) {
    case 'executing':
    case 'pending':
    case 'validating':
    case 'scheduled':
      return UI_COLORS.PRIMARY;
    case 'awaiting_user':
      return UI_COLORS.WARNING;
    case 'success':
      return UI_COLORS.TEXT_DEFAULT;
    case 'cancelled':
      return UI_COLORS.TEXT_DIM;
    case 'denied':
      return UI_COLORS.WARNING;
    case 'error':
      return UI_COLORS.ERROR;
    default:
      return UI_COLORS.TEXT_DEFAULT;
  }
}

/**
 * Get the icon for a tool status
 *
 * Uses centralized UI_SYMBOLS as single source of truth for status icons.
 *
 * @param status - The tool status
 * @returns Icon character for the status
 */
export function getStatusIcon(status: ToolStatus): string {
  switch (status) {
    case 'pending':
      return UI_SYMBOLS.STATUS.PENDING;
    case 'validating':
      return UI_SYMBOLS.STATUS.VALIDATING;
    case 'scheduled':
      return UI_SYMBOLS.STATUS.SCHEDULED;
    case 'executing':
      return UI_SYMBOLS.STATUS.EXECUTING;
    case 'success':
      return UI_SYMBOLS.STATUS.SUCCESS;
    case 'error':
      return UI_SYMBOLS.STATUS.ERROR;
    case 'cancelled':
      return UI_SYMBOLS.STATUS.CANCELLED;
    case 'denied':
      return UI_SYMBOLS.STATUS.DENIED;
    case 'awaiting_user':
      return UI_SYMBOLS.STATUS.AWAITING_USER;
    default:
      return '?';
  }
}
