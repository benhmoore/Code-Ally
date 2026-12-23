/** One glyph, one meaning. A tool cannot replace the glyph of its state. */
export const GLYPHS = {
  waiting: '○',
  needsYou: '◌',
  done: '✓',
  failed: '✕',
  denied: '⊗',
  canceled: '⊘',
  /** The selected row, or the user's own text. */
  selected: '>',
  separator: '·',
  /** Belongs to the row above. */
  child: '↳',
  todo: '☐',
  todoDone: '☑',
  /** List items only. */
  bullet: '•',
  thought: '∴',
  added: '+',
  removed: '−',
} as const;

/** Frames for work in progress, and for a request the model has not answered yet. */
export const SPINNERS = {
  arc: ['◜', '◠', '◝', '◞', '◡', '◟'],
  /** Not a spinner on purpose: nothing has arrived. Six frames keep it in step with the arc. */
  blink: [GLYPHS.waiting, GLYPHS.waiting, GLYPHS.waiting, ' ', ' ', ' '],
} as const;

export const RULE = '─';
