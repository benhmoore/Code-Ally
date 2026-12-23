/** How the state of a tool call and the severity of a notice read. */
import type { NoticeSeverity, ToolCallState, ToolStatus } from '../../types/index.js';
import { GLYPHS } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';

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

export const getNoticeRole = (severity: NoticeSeverity = 'info'): Role =>
  severity === 'error' ? 'danger' : severity === 'warning' ? 'warning' : 'muted';

const STATUS: Record<ToolStatus, { glyph: string; /** Ordinary text unless given. */ role?: Role }> = {
  pending: { glyph: GLYPHS.waiting, role: 'accent' },
  validating: { glyph: GLYPHS.waiting, role: 'accent' },
  scheduled: { glyph: GLYPHS.waiting, role: 'accent' },
  // Drawn as a spinner where it can move.
  executing: { glyph: GLYPHS.waiting, role: 'accent' },
  awaiting_user: { glyph: GLYPHS.needsYou, role: 'warning' },
  success: { glyph: GLYPHS.done },
  error: { glyph: GLYPHS.failed, role: 'danger' },
  denied: { glyph: GLYPHS.denied, role: 'warning' },
  cancelled: { glyph: GLYPHS.canceled, role: 'muted' },
};

export const getStatusRole = (status: ToolStatus): Role | undefined => STATUS[status].role;
export const getStatusGlyph = (status: ToolStatus): string => STATUS[status].glyph;
