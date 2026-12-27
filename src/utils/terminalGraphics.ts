/**
 * Kitty graphics protocol with Unicode placeholders.
 *
 * An image is sent to the terminal once and given a virtual placement. It then
 * appears wherever its placeholder characters are printed. Placeholders are
 * ordinary text, so Ink can lay out, clip, scroll and repaint them.
 *
 * https://sw.kovidgoyal.net/kitty/graphics-protocol/#unicode-placeholders
 */

import type { TerminalInputStream } from './terminalInput.js';

const PLACEHOLDER = '\u{10EEEE}';

/** First 64 entries of Kitty's rowcolumn-diacritics.txt, covering a 4× expanded preview. */
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f,
  0x0346, 0x034a, 0x034b, 0x034c, 0x0350, 0x0351, 0x0352, 0x0357,
  0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484,
  0x0485, 0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597,
  0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1,
  0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611,
  0x0612, 0x0613, 0x0614, 0x0615, 0x0616, 0x0617, 0x0657, 0x0658,
].map(code => String.fromCodePoint(code));

/** Image IDs travel in a 24-bit foreground colour. */
export const MAX_IMAGE_ID = 0xffffff;

/** Payload limit per escape sequence. */
const CHUNK_SIZE = 4096;

const command = (control: string, payload = ''): string => `\x1b_G${control}${payload && `;${payload}`}\x1b\\`;

/** Send a PNG and size it to a cell box. Nothing is drawn until its placeholders are printed. */
export function transmitImage(id: number, png: Buffer, columns: number, rows: number): string {
  const data = png.toString('base64');
  let sequence = '';
  for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
    const more = offset + CHUNK_SIZE < data.length ? 1 : 0;
    const control = offset === 0 ? `a=T,U=1,i=${id},f=100,c=${columns},r=${rows},` : '';
    sequence += command(`${control}q=2,m=${more}`, data.slice(offset, offset + CHUNK_SIZE));
  }
  return sequence;
}

/** Remove an image and free its data. */
export function deleteImage(id: number): string {
  return command(`a=d,d=I,i=${id},q=2`);
}

/**
 * Text that displays a transmitted image. Every cell names its own row and
 * column, so a clipped or partly repainted image still draws correctly.
 */
export function imagePlaceholder(id: number, columns: number, rows: number): string {
  const color = `\x1b[38;2;${(id >> 16) & 0xff};${(id >> 8) & 0xff};${id & 0xff}m`;
  return DIACRITICS.slice(0, rows).map(row =>
    color + DIACRITICS.slice(0, columns).map(column => PLACEHOLDER + row + column).join('') + '\x1b[39m',
  ).join('\n');
}

const SUPPORT_QUERY_ID = 31;
const FEATURE_QUERY_ID = 32;
const PROBE_TIMEOUT_MS = 2000;

/**
 * Graphics query, placeholder feature query, then device attributes, which
 * every terminal answers and so marks the end of the replies. The cursor is
 * restored and the line cleared in case a terminal prints what it cannot parse.
 */
const PROBE = '\x1b7'
  + command(`a=q,i=${SUPPORT_QUERY_ID},s=1,v=1,t=d,f=24`, 'AAAA')
  + command(`a=q,i=${FEATURE_QUERY_ID},e=T,U=1`)
  + '\x1b[c'
  + '\x1b8\x1b[K';

/** First iTerm2 release checked to draw placeholders. */
const ITERM_MINIMUM = [3, 7, 10];

function atLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split('.').map(part => Number.parseInt(part, 10) || 0);
  for (const [index, required] of minimum.entries()) {
    const part = parts[index] ?? 0;
    if (part !== required) return part > required;
  }
  return true;
}

/**
 * Terminals known to draw placeholders, for those that answer graphics queries
 * but predate feature queries.
 */
export function isKnownPlaceholderTerminal(env: NodeJS.ProcessEnv): boolean {
  if (env.TERM_PROGRAM === 'iTerm.app') return atLeast(env.TERM_PROGRAM_VERSION ?? '', ITERM_MINIMUM);
  // iTerm2 also sets these, which ssh commonly forwards.
  if (env.LC_TERMINAL === 'iTerm2') return atLeast(env.LC_TERMINAL_VERSION ?? '', ITERM_MINIMUM);
  return env.TERM_PROGRAM === 'ghostty' || /^xterm-(?:kitty|ghostty)$/.test(env.TERM ?? '');
}

/**
 * Ask the terminal whether it can draw images through placeholders.
 *
 * A graphics reply alone is not enough: some terminals implement the protocol
 * without placeholders and would print them as text. Anything short of clear
 * support resolves to false.
 */
export function detectImageSupport(
  input: Pick<TerminalInputStream, 'onReport'>,
  write: (sequence: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  // Terminal.app has no graphics support and can print the query as text.
  if (env.TERM_PROGRAM === 'Apple_Terminal' || env.TERM === 'dumb' || env.TERM === 'linux') return Promise.resolve(false);

  return new Promise(resolve => {
    let graphics = false;
    let placeholders: boolean | undefined;
    const finish = (supported: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(supported);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    const unsubscribe = input.onReport(report => {
      if (report.kind === 'deviceAttributes') {
        finish(graphics && (placeholders ?? isKnownPlaceholderTerminal(env)));
        return;
      }
      if (report.kind !== 'graphics') return;
      const [control = '', message] = report.body.split(';');
      const keys = new Set(control.split(','));
      if (keys.has(`i=${SUPPORT_QUERY_ID}`)) graphics = message === 'OK';
      // Without `e` in the reply the terminal does not know feature queries.
      else if (keys.has(`i=${FEATURE_QUERY_ID}`) && keys.has('e=T')) placeholders = message === 'OK' && keys.has('U=1');
    });
    write(PROBE);
  });
}
