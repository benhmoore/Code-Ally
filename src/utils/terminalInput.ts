/**
 * Terminal input stream that separates terminal *reports* from keyboard input.
 *
 * With mouse tracking enabled, the terminal writes SGR mouse reports on stdin
 * (`ESC [ < Cb ; Cx ; Cy M` / `m`), and a cursor-position query is answered
 * there too (`ESC [ row ; col R`), as are graphics (`ESC _ G … ESC \`),
 * background color (`ESC ] 11 ; … ESC \`) and device attribute
 * (`ESC [ ? … c`) queries. Ink's key parser knows none of
 * them, so this stream sits between the terminal and Ink: reports are taken out and
 * published as typed events, everything else passes through untouched.
 */

import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { CURSOR_POSITION_REQUEST } from './terminal.js';

export type MouseButton = 'left' | 'middle' | 'right' | 'none';

export interface MouseEvent {
  /** A drag is movement with the button held. */
  kind: 'press' | 'drag' | 'release' | 'wheel';
  button: MouseButton;
  /** Direction for wheel events. */
  wheel?: 'up' | 'down';
  /** 1-based terminal column. */
  column: number;
  /** 1-based terminal row. */
  row: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

export interface CursorPosition {
  /** 1-based terminal row. */
  row: number;
  /** 1-based terminal column. */
  column: number;
}

/** Answer to a capability query. */
export type TerminalReport =
  | { kind: 'graphics'; /** Reply between `ESC _ G` and the terminator. */ body: string }
  | { kind: 'background'; background: TerminalBackground }
  | { kind: 'deviceAttributes' };

export type TerminalBackground = 'dark' | 'light';

const SGR_MOUSE_PATTERN = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const X10_MOUSE_PATTERN = /^\x1b\[M[\s\S]{3}/;
const CURSOR_REPORT_PATTERN = /^\x1b\[(\d+);(\d+)R/;
const GRAPHICS_REPORT_PATTERN = /^\x1b_G([^\x1b]{0,512})\x1b\\/;
const BACKGROUND_REPORT_PATTERN = /^\x1b\]11;([^\x07\x1b]{0,64})(?:\x07|\x1b\\)/;
const DEVICE_ATTRIBUTES_PATTERN = /^\x1b\[\?[\d;]*c/;
/** modifyOtherKeys Enter with Shift (2) or Ctrl (5). */
const MODIFIED_ENTER_PATTERN = /^\x1b\[27;([25]);13~/;
/** An ESC-prefixed tail that could still become one of the reports above. */
const PARTIAL_REPORT_PATTERN = /^\x1b(?:\[(?:<[\d;]*|\?[\d;]*|M[\s\S]{0,2}|[\d;]*)?|_(?:G[^\x1b]{0,512}\x1b?)?|\](?:1(?:1(?:;[^\x07\x1b]{0,64}\x1b?)?)?)?)?$/;
/** A partial reply that no key press begins with. */
const PARTIAL_REPLY_PATTERN = /^\x1b(?:\[\?|_G|\]11;)/;
/** How long a partial sequence at a chunk boundary is held before it is passed on. */
const PARTIAL_FLUSH_MS = 30;
/** Replies are never typed, so a slow connection gets longer to finish one. */
const PARTIAL_REPLY_FLUSH_MS = 500;

const BUTTON_MASK = 0b11;
const SHIFT_FLAG = 4;
const ALT_FLAG = 8;
const CTRL_FLAG = 16;
const MOTION_FLAG = 32;
const WHEEL_FLAG = 64;

/** Decode one SGR mouse report. */
export function parseSgrMouseReport(sequence: string): MouseEvent | null {
  const match = SGR_MOUSE_PATTERN.exec(sequence);
  if (!match) {
    return null;
  }
  const code = Number(match[1]);
  const column = Number(match[2]);
  const row = Number(match[3]);
  const released = match[4] === 'm';
  const modifiers = { shift: (code & SHIFT_FLAG) !== 0, alt: (code & ALT_FLAG) !== 0, ctrl: (code & CTRL_FLAG) !== 0 };

  if (code & WHEEL_FLAG) {
    return { kind: 'wheel', button: 'none', wheel: (code & BUTTON_MASK) === 0 ? 'up' : 'down', column, row, ...modifiers };
  }
  const button = (['left', 'middle', 'right', 'none'] as const)[code & BUTTON_MASK] ?? 'none';
  return { kind: released ? 'release' : code & MOTION_FLAG ? 'drag' : 'press', button, column, row, ...modifiers };
}

/** Decode a cursor position report. */
export function parseCursorReport(sequence: string): CursorPosition | null {
  const match = CURSOR_REPORT_PATTERN.exec(sequence);
  return match ? { row: Number(match[1]), column: Number(match[2]) } : null;
}

/** Whether an OSC 11 answer such as `rgb:1e1e/1e1e/1e1e` names a dark or a light color. */
export function parseBackgroundReport(body: string): TerminalBackground | undefined {
  const channels = /^rgba?:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})/i.exec(body)?.slice(1)
    .map(channel => parseInt(channel, 16) / (16 ** channel.length - 1));
  if (!channels) return undefined;
  const [red, green, blue] = channels as [number, number, number];
  return 0.299 * red + 0.587 * green + 0.114 * blue > 0.5 ? 'light' : 'dark';
}

export interface TerminalInputEvents {
  mouse: [event: MouseEvent];
  report: [report: TerminalReport];
}

/**
 * Readable that Ink consumes in place of process.stdin.
 *
 * TTY-specific members Ink relies on (`isTTY`, `setRawMode`, `ref`, `unref`)
 * are forwarded to the underlying stream so raw mode still applies to the
 * real terminal.
 */
export class TerminalInputStream extends Readable {
  private readonly events = new EventEmitter<TerminalInputEvents>();
  private pending = '';
  private flushTimer: NodeJS.Timeout | undefined;
  private reportedBackground: TerminalBackground | undefined;
  private cursorReportWaiters: Array<(position: CursorPosition) => void> = [];

  constructor(private readonly source: NodeJS.ReadStream) {
    super();
    source.setEncoding('utf8');
    source.on('data', this.handleSourceData);
    source.on('end', () => this.push(null));
  }

  get isTTY(): boolean {
    return this.source.isTTY === true;
  }

  setRawMode(enabled: boolean): this {
    this.source.setRawMode?.(enabled);
    return this;
  }

  ref(): this {
    this.source.ref?.();
    return this;
  }

  unref(): this {
    this.source.unref?.();
    return this;
  }

  override _read(): void {
    // Data is pushed as the terminal delivers it; nothing to pull.
  }

  onMouse(listener: (event: MouseEvent) => void): () => void {
    this.events.on('mouse', listener);
    return () => this.events.off('mouse', listener);
  }

  /** What the terminal last said about its background, if it has answered. */
  get background(): TerminalBackground | undefined {
    return this.reportedBackground;
  }

  /** Receive answers to graphics, background and device attribute queries. */
  onReport(listener: (report: TerminalReport) => void): () => void {
    this.events.on('report', listener);
    return () => this.events.off('report', listener);
  }

  /**
   * Ask the terminal where its cursor is. Resolves with the report, or
   * rejects when the terminal does not answer within `timeoutMs`.
   */
  requestCursorPosition(write: (sequence: string) => void, timeoutMs = 250): Promise<CursorPosition> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cursorReportWaiters = this.cursorReportWaiters.filter((waiter) => waiter !== settle);
        reject(new Error('Terminal did not report its cursor position'));
      }, timeoutMs);
      const settle = (position: CursorPosition) => {
        clearTimeout(timer);
        resolve(position);
      };
      this.cursorReportWaiters.push(settle);
      write(CURSOR_POSITION_REQUEST);
    });
  }

  private readonly handleSourceData = (chunk: string | Buffer): void => {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.consume(this.pending + chunk.toString());
  };

  /** Split `text` into reports (published) and key input (pushed downstream). */
  private consume(text: string): void {
    let passthrough = '';
    let index = 0;

    while (index < text.length) {
      const escape = text.indexOf('\x1b', index);
      if (escape < 0) {
        passthrough += text.slice(index);
        break;
      }
      passthrough += text.slice(index, escape);
      const rest = text.slice(escape);

      // xterm modifyOtherKeys encodes Shift+Enter and Ctrl+Enter differently
      // from CSI-u. Normalize only these unambiguous chords; a legacy CR stays
      // ordinary Enter.
      const modifiedEnter = MODIFIED_ENTER_PATTERN.exec(rest);
      if (modifiedEnter) {
        passthrough += `\x1b[13;${modifiedEnter[1]}u`;
        index = escape + modifiedEnter[0].length;
        continue;
      }
      const sgr = SGR_MOUSE_PATTERN.exec(rest);
      if (sgr) {
        const event = parseSgrMouseReport(sgr[0]);
        if (event) this.events.emit('mouse', event);
        index = escape + sgr[0].length;
        continue;
      }
      const x10 = X10_MOUSE_PATTERN.exec(rest);
      if (x10) {
        // Legacy encoding only arrives from terminals without SGR support;
        // it carries no usable coordinates beyond 223 columns, so drop it.
        index = escape + x10[0].length;
        continue;
      }
      // Always removed, so a reply that arrives late never reaches the prompt.
      const graphics = GRAPHICS_REPORT_PATTERN.exec(rest);
      const attributes = graphics ? null : DEVICE_ATTRIBUTES_PATTERN.exec(rest);
      if (graphics || attributes) {
        this.events.emit('report', graphics ? { kind: 'graphics', body: graphics[1]! } : { kind: 'deviceAttributes' });
        index = escape + (graphics ?? attributes)![0].length;
        continue;
      }
      const color = BACKGROUND_REPORT_PATTERN.exec(rest);
      if (color) {
        const background = parseBackgroundReport(color[1]!);
        if (background) {
          this.reportedBackground = background;
          this.events.emit('report', { kind: 'background', background });
        }
        index = escape + color[0].length;
        continue;
      }
      const cursor = this.cursorReportWaiters.length > 0 ? CURSOR_REPORT_PATTERN.exec(rest) : null;
      if (cursor) {
        const waiter = this.cursorReportWaiters.shift();
        waiter?.(parseCursorReport(cursor[0])!);
        index = escape + cursor[0].length;
        continue;
      }
      if (PARTIAL_REPORT_PATTERN.test(rest)) {
        // The chunk ended inside what may be a report: wait for the rest.
        this.pending = rest;
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined;
          const held = this.pending;
          this.pending = '';
          if (held) this.push(held);
        }, PARTIAL_REPLY_PATTERN.test(rest) ? PARTIAL_REPLY_FLUSH_MS : PARTIAL_FLUSH_MS);
        if (passthrough) this.push(passthrough);
        return;
      }

      // Any other escape sequence is keyboard input for Ink.
      passthrough += '\x1b';
      index = escape + 1;
    }

    this.pending = '';
    if (passthrough) this.push(passthrough);
  }
}
