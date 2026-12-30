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

/** Kitty's rowcolumn-diacritics.txt, in order, as inclusive runs of code points. */
const DIACRITICS = ('305 30d-30e 310 312 33d-33f 346 34a-34c 350-352 357 35b 363-36f 483-487 592-595 597-599 '
  + '59c-5a1 5a8-5a9 5ab-5ac 5af 5c4 610-617 657-65b 65d-65e 6d6-6dc 6df-6e2 6e4 6e7-6e8 6eb-6ec 730 732-733 '
  + '735-736 73a 73d 73f-741 743 745 747 749-74a 7eb-7f1 7f3 816-819 81b-823 825-827 829-82d 951 953-954 '
  + 'f82-f83 f86-f87 135d-135f 17dd 193a 1a17 1a75-1a7c 1b6b 1b6d-1b73 1cd0-1cd2 1cda-1cdb 1ce0 1dc0-1dc1 '
  + '1dc3-1dc9 1dcb-1dcc 1dd1-1de6 1dfe 20d0-20d1 20d4-20d7 20db-20dc 20e1 20e7 20e9 20f0 2cef-2cf1 2de0-2dff '
  + 'a66f a67c-a67d a6f0-a6f1 a8e0-a8f1 aab0 aab2-aab3 aab7-aab8 aabe-aabf aac1 fe20-fe26 10a0f 10a38 '
  + '1d185-1d189 1d1aa-1d1ad 1d242-1d244').split(' ').flatMap(run => {
  const [first, last = first] = run.split('-').map(hex => Number.parseInt(hex, 16));
  return Array.from({ length: last! - first! + 1 }, (_, index) => String.fromCodePoint(first! + index));
});

/** The most rows or columns a placeholder can address. */
export const MAX_PLACEHOLDER_CELLS = DIACRITICS.length;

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
