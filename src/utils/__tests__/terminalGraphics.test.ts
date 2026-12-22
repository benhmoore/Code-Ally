import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectImageSupport, imagePlaceholder, isKnownPlaceholderTerminal, transmitImage } from '../terminalGraphics.js';
import { TerminalInputStream } from '../terminalInput.js';

const reply = (body: string) => `\x1b_G${body}\x1b\\`;
const OK = reply('i=31;OK');
const ATTRIBUTES = '\x1b[?62;4c';
const ITERM = { TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.7.10' };

function terminal() {
  const source = new PassThrough();
  const input = new TerminalInputStream(source as unknown as NodeJS.ReadStream);
  let typed = '';
  input.on('data', chunk => { typed += String(chunk); });
  return { source, input, typed: () => typed };
}

afterEach(() => { vi.useRealTimers(); });

describe('detectImageSupport', () => {
  it.each([
    ['placeholders confirmed', OK + reply('i=32,e=T,U=1;OK'), {}, true],
    ['placeholders denied by a known terminal', OK + reply('i=32,e=T;OK'), ITERM, false],
    ['graphics only, unknown terminal', OK + reply('i=32;OK'), {}, false],
    ['graphics only, known terminal', OK, ITERM, true],
    ['graphics only, older iTerm2', OK, { ...ITERM, TERM_PROGRAM_VERSION: '3.5.2' }, false],
    ['graphics error', reply('i=31;EINVAL:no'), ITERM, false],
    ['no graphics reply, as in tmux', '', ITERM, false],
  ])('%s', async (_name, replies, env, expected) => {
    const { source, input, typed } = terminal();
    const result = detectImageSupport(input, () => source.write(`a${replies}${ATTRIBUTES}b`), env);
    expect(await result).toBe(expected);
    await vi.waitFor(() => expect(typed()).toBe('ab'));
  });

  it('gives up on a silent terminal and drops replies that arrive later', async () => {
    const { source, input, typed } = terminal();
    expect(await detectImageSupport(input, () => undefined, ITERM, 5)).toBe(false);
    source.write(`x${OK}${ATTRIBUTES}y`);
    await vi.waitFor(() => expect(typed()).toBe('xy'));
  });

  it('reassembles a reply split across slow chunks', async () => {
    const { source, input, typed } = terminal();
    const result = detectImageSupport(input, () => source.write(OK + '\x1b_Gi=32,e=T,'), {});
    await new Promise(resolve => setTimeout(resolve, 60));
    source.write(`U=1;OK\x1b\\${ATTRIBUTES}z`);
    expect(await result).toBe(true);
    await vi.waitFor(() => expect(typed()).toBe('z'));
  });

  it('does not query a terminal that would print the query', async () => {
    const write = vi.fn();
    expect(await detectImageSupport(terminal().input, write, { TERM_PROGRAM: 'Apple_Terminal' })).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('recognises iTerm2 over ssh', () => {
    expect(isKnownPlaceholderTerminal({ LC_TERMINAL: 'iTerm2', LC_TERMINAL_VERSION: '3.8.0' })).toBe(true);
    expect(isKnownPlaceholderTerminal({ TERM: 'xterm-256color' })).toBe(false);
  });
});

describe('image sequences', () => {
  it('splits the payload into valid chunks', () => {
    const png = Buffer.alloc(7000, 1);
    const chunks = [...transmitImage(5, png, 8, 4).matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    expect(chunks.map(chunk => chunk[1])).toEqual(['a=T,U=1,i=5,f=100,c=8,r=4,q=2,m=1', 'q=2,m=1', 'q=2,m=0']);
    expect(chunks.every(chunk => chunk[2]!.length <= 4096)).toBe(true);
    expect(Buffer.from(chunks.map(chunk => chunk[2]).join(''), 'base64')).toEqual(png);
  });

  it('encodes the image in the colour and each cell in its marks', () => {
    expect(imagePlaceholder(0x010203, 2, 2)).toBe([
      '\x1b[38;2;1;2;3m\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305\u030D\x1b[39m',
      '\x1b[38;2;1;2;3m\u{10EEEE}\u030D\u0305\u{10EEEE}\u030D\u030D\x1b[39m',
    ].join('\n'));
  });
});
