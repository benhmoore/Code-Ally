/** What the state of a call looks like and is called, everywhere it is shown. */
import type { NoticeSeverity, ToolCallState, ToolStatus } from '../../types/index.js';
import { isFinishedToolStatus } from '../../utils/toolStatus.js';
import { GLYPHS } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';

export interface Outcome {
  /** Still, for text and for work that has not begun. A running call is drawn with a spinner. */
  glyph: string;
  /** Said in front of the name where the glyph alone would leave a question. */
  word?: string;
  /** Ordinary text unless given. */
  role?: Role;
  finished: boolean;
}

const STATES: Record<ToolStatus, Omit<Outcome, 'finished'>> = {
  pending: { glyph: GLYPHS.waiting, role: 'muted' },
  validating: { glyph: GLYPHS.waiting, role: 'muted', word: 'Checking' },
  scheduled: { glyph: GLYPHS.waiting, role: 'muted', word: 'Queued' },
  executing: { glyph: GLYPHS.waiting, role: 'accent' },
  awaiting_user: { glyph: GLYPHS.needsYou, role: 'warning', word: 'Awaiting approval' },
  success: { glyph: GLYPHS.done },
  error: { glyph: GLYPHS.failed, role: 'danger' },
  denied: { glyph: GLYPHS.denied, role: 'warning', word: 'Denied' },
  cancelled: { glyph: GLYPHS.canceled, role: 'muted', word: 'Canceled' },
};

/** Why it ended, where the reason has a word of its own. */
const REASONS: Partial<Record<NonNullable<ToolCallState['error_type']>, string>> = {
  policy_denied: 'Policy denied',
  approval_cancelled: 'Withdrawn',
  approval_conflict: 'Skipped',
  interrupted: 'Interrupted',
};

export function outcomeOf({ status, error_type }: Pick<ToolCallState, 'status' | 'error_type'>): Outcome {
  const state = STATES[status];
  const reason = (status === 'denied' || status === 'cancelled') && error_type && REASONS[error_type];
  return { ...state, ...(reason && { word: reason }), finished: isFinishedToolStatus(status) };
}

export const noticeRole = (severity: NoticeSeverity = 'info'): Role =>
  severity === 'error' ? 'danger' : severity === 'warning' ? 'warning' : 'muted';
