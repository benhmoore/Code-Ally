/** What the state of a call looks like and is called, everywhere it is shown. */
import type { NoticeSeverity, ToolCallState, ToolStatus } from '../../types/index.js';
import { isFinishedToolStatus, toolStatusWord } from '../../utils/toolStatus.js';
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

const STATES: Record<ToolStatus, Omit<Outcome, 'word' | 'finished'>> = {
  pending: { glyph: GLYPHS.waiting, role: 'muted' },
  validating: { glyph: GLYPHS.waiting, role: 'muted' },
  scheduled: { glyph: GLYPHS.waiting, role: 'muted' },
  executing: { glyph: GLYPHS.waiting, role: 'accent' },
  awaiting_user: { glyph: GLYPHS.needsYou, role: 'warning' },
  success: { glyph: GLYPHS.done },
  error: { glyph: GLYPHS.failed, role: 'danger' },
  denied: { glyph: GLYPHS.denied, role: 'warning' },
  cancelled: { glyph: GLYPHS.canceled, role: 'muted' },
};

export function outcomeOf({ status, error_type }: Pick<ToolCallState, 'status' | 'error_type'>): Outcome {
  return { ...STATES[status], word: toolStatusWord(status, error_type), finished: isFinishedToolStatus(status) };
}

export const noticeRole = (severity: NoticeSeverity = 'info'): Role =>
  severity === 'error' ? 'danger' : severity === 'warning' ? 'warning' : 'muted';
