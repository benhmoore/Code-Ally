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

/** One terminal cell per beat. Repeated frames hold without repainting. */
export const MOTION = {
  active: '◜◠◝◞◡◟',
  waiting: '○○○∘··∘○',
  thinking: '⠁⠂⠄⡀⢀⠠⠐⠈',
  scan: '⠇⠋⠙⠸⠴⠦',
  flow: '⠉⠛⠶⠤⠤',
  compact: '⡇⣇⣧⣷⣿⣶⠶⠒',
  retry: '◴◴◴◴◴◷◷◷◷◷◶◶◶◶◶◵◵◵◵◵',
  stop: '◉◎○▪',
  attention: `○◎${GLYPHS.needsYou}`,
} as const;

export type Motion = keyof typeof MOTION;

export const RULE = '─';
