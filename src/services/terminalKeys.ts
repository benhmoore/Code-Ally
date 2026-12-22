/** Turns key names into what a terminal sends for them. */

const PLAIN: Record<string, string> = {
  enter: '\r', return: '\r', tab: '\t', escape: '\x1b', esc: '\x1b', space: ' ', backspace: '\x7f',
};
/** Final letters of cursor sequences: ESC [ A, or ESC O A in application mode. */
const CURSOR: Record<string, string> = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
/** Numbers of ESC [ n ~ sequences. */
const NUMBERED: Record<string, number> = {
  insert: 2, delete: 3, pageup: 5, pagedown: 6,
  f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24,
};
const FUNCTION: Record<string, string> = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };
const MODIFIERS: Record<string, number> = { shift: 1, alt: 2, ctrl: 4 };

export const KEY_HELP = 'Enter, Tab, Escape, Space, Backspace, Delete, Insert, Up, Down, Left, Right, Home, End, PageUp, PageDown, '
  + 'F1-F12 or a single character, with optional Ctrl+, Alt+ or Shift+';

export function encodeKey(name: string, applicationCursor = false): string {
  const parts = name.length > 1 ? name.split('+') : [name];
  // "Ctrl++" means Ctrl and the plus key.
  if (parts.length > 2 && parts.at(-1) === '' && parts.at(-2) === '') parts.splice(-2, 2, '+');
  const key = parts.pop()!;
  let modifiers = 0;
  for (const part of parts) {
    const modifier = MODIFIERS[part.trim().toLowerCase()];
    if (!modifier) throw unknownKey(name);
    modifiers |= modifier;
  }
  const lower = key.trim().toLowerCase();
  if (Object.hasOwn(CURSOR, lower)) {
    if (modifiers) return `\x1b[1;${modifiers + 1}${CURSOR[lower]}`;
    return `\x1b${applicationCursor ? 'O' : '['}${CURSOR[lower]}`;
  }
  if (Object.hasOwn(FUNCTION, lower)) return modifiers ? `\x1b[1;${modifiers + 1}${FUNCTION[lower]}` : `\x1bO${FUNCTION[lower]}`;
  if (Object.hasOwn(NUMBERED, lower)) return `\x1b[${NUMBERED[lower]}${modifiers ? `;${modifiers + 1}` : ''}~`;
  if (lower === 'tab' && modifiers === MODIFIERS.shift) return '\x1b[Z';

  let sequence: string;
  if (Object.hasOwn(PLAIN, lower)) sequence = PLAIN[lower]!;
  else if ([...key].length === 1) sequence = modifiers & MODIFIERS.shift! ? key.toUpperCase() : key;
  else throw unknownKey(name);
  if (modifiers & MODIFIERS.ctrl!) {
    const code = sequence.toUpperCase().charCodeAt(0);
    if (sequence === ' ') sequence = '\0';
    else if (sequence === '?') sequence = '\x7f';
    else if (sequence.length === 1 && code >= 64 && code <= 95) sequence = String.fromCharCode(code - 64);
    else throw unknownKey(name);
  }
  return modifiers & MODIFIERS.alt! ? `\x1b${sequence}` : sequence;
}

function unknownKey(name: string): Error {
  return new Error(`Unknown key "${name}". Use ${KEY_HELP}.`);
}
