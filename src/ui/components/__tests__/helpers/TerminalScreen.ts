import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

/**
 * Minimal terminal emulator Ink can write to in tests, exposing painted frames.
 * Wide (double-width) characters are not supported; each code point is one cell.
 */
export class TerminalScreen extends EventEmitter {
  readonly frames: string[][] = [];

  public columns: number;
  public rows: number;
  public isTTY = true;

  private grid: string[][];
  private x = 0;
  private y = 0;
  private synchronized = false;
  private inverse = false;
  private inverted: boolean[][] = [];

  constructor(columns = 100, rows = 40) {
    super();
    this.columns = columns;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array.from({ length: columns }, () => ' '));
  }

  get screen(): string[] {
    return this.grid.map((row) => row.join('').replace(/\s+$/, ''));
  }

  /** Text drawn in inverse video, by row. */
  get highlighted(): string[] {
    return this.grid.map((row, y) => row.filter((_, x) => this.inverted[y]?.[x]).join(''));
  }

  write = (data: string): boolean => {
    const pattern = new RegExp(
      [
        '\x1b\\[([?><=]?)([\\d;]*)([A-Za-z])', // CSI sequence
        '\x1b\\][\\s\\S]*?(?:\x07|\x1b\\\\)', // OSC sequence ended by BEL or ESC backslash
        '\n',
        '\r',
        '.', // any other single code point
      ].join('|'),
      'gu',
    );
    for (const match of data.matchAll(pattern)) {
      const token = match[0];
      if (match[3] !== undefined) {
        this.handleCsi(match[1] ?? '', match[2] ?? '', match[3]);
      } else if (token.startsWith('\x1b]')) {
        // Ignore OSC (titles, hyperlinks, etc.)
      } else if (token === '\n') {
        this.newline();
      } else if (token === '\r') {
        this.x = 0;
      } else {
        this.print(token);
      }
    }
    this.recordFrame();
    return true;
  };

  private print(text: string): void {
    if (this.x >= this.columns) {
      this.newline();
    }
    const row = this.grid[this.y];
    if (row !== undefined) {
      row[this.x] = text;
      (this.inverted[this.y] ??= [])[this.x] = this.inverse;
    }
    this.x += 1;
  }

  private newline(): void {
    this.x = 0;
    this.y += 1;
    if (this.y >= this.rows) {
      this.scroll();
    }
  }

  private scroll(): void {
    this.grid.shift();
    this.inverted.shift();
    this.inverted[this.rows - 1] = [];
    this.grid.push(Array.from({ length: this.columns }, () => ' '));
    this.y = this.rows - 1;
  }

  private handleCsi(intermediate: string, params: string, final: string): void {
    if (intermediate === '?') {
      if (params === '2026' && (final === 'h' || final === 'l')) {
        this.synchronized = final === 'h';
      }
      return;
    }
    if (intermediate !== '') {
      return;
    }
    const nums = params.split(';').map((p) => (p === '' ? undefined : Number(p)));
    const n = (i: number): number => {
      const v = nums[i];
      return v === undefined || v === 0 ? 1 : v;
    };
    switch (final) {
      case 'A':
        this.y -= n(0);
        break;
      case 'B':
        this.y += n(0);
        break;
      case 'C':
        this.x += n(0);
        break;
      case 'D':
        this.x -= n(0);
        break;
      case 'E':
        this.y += n(0);
        this.x = 0;
        break;
      case 'G':
        this.x = n(0) - 1;
        break;
      case 'H':
        this.y = n(0) - 1;
        this.x = n(1) - 1;
        break;
      case 'J':
        this.eraseDisplay(nums[0]);
        break;
      case 'K':
        this.eraseLine(nums[0]);
        break;
      case 'm':
        for (const code of nums) {
          if (code === 7) this.inverse = true;
          else if (code === 27 || code === 0 || code === undefined) this.inverse = false;
        }
        return;
      default:
        // Styling must not disturb the pending wrap after a full-width line.
        return;
    }
    this.clampCursor();
  }

  private eraseDisplay(mode: number | undefined): void {
    if (mode === 2 || mode === 3) {
      this.inverted = [];
      this.grid = Array.from({ length: this.rows }, () => Array.from({ length: this.columns }, () => ' '));
      return;
    }
    // Empty or 0: erase from cursor down (cursor row inclusive).
    for (let y = this.y; y < this.rows; y += 1) {
      const row = this.grid[y];
      if (row === undefined) continue;
      const from = y === this.y ? this.x : 0;
      for (let x = from; x < this.columns; x += 1) {
        row[x] = ' ';
      }
      this.inverted[y] = (this.inverted[y] ?? []).slice(0, from);
    }
  }

  private eraseLine(mode: number | undefined): void {
    const row = this.grid[this.y];
    if (row === undefined) return;
    if (mode === 2) {
      row.fill(' ');
    } else if (mode === 1) {
      for (let x = 0; x <= this.x; x += 1) {
        row[x] = ' ';
      }
    } else {
      // Empty or 0: erase from cursor to end of line.
      for (let x = this.x; x < this.columns; x += 1) {
        row[x] = ' ';
      }
      this.inverted[this.y] = (this.inverted[this.y] ?? []).slice(0, this.x);
    }
  }

  private clampCursor(): void {
    this.x = Math.min(Math.max(this.x, 0), this.columns - 1);
    this.y = Math.min(Math.max(this.y, 0), this.rows - 1);
  }

  private recordFrame(): void {
    if (this.synchronized) {
      return;
    }
    const frame = this.screen;
    const last = this.frames[this.frames.length - 1];
    if (last !== undefined && last.length === frame.length && last.every((line, i) => line === frame[i])) {
      return;
    }
    this.frames.push(frame);
  }
}

/** Minimal stdin replacement Ink's useInput can attach to. */
export class TerminalKeyboard extends PassThrough {
  public isTTY = true;

  setRawMode = (): this => {
    return this;
  };

  ref = (): this => {
    return this;
  };

  unref = (): this => {
    return this;
  };
}

/** How many rows content common to both frames moved. */
export function verticalShift(before: readonly string[], after: readonly string[]): number | undefined {
  const unique = (lines: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    const indices = new Map<string, number>();
    lines.forEach((line, i) => {
      if (line.trim().length <= 3) {
        return;
      }
      counts.set(line, (counts.get(line) ?? 0) + 1);
      if (!indices.has(line)) {
        indices.set(line, i);
      }
    });
    const result = new Map<string, number>();
    for (const [line, index] of indices) {
      if (counts.get(line) === 1) {
        result.set(line, index);
      }
    }
    return result;
  };

  const beforeUnique = unique(before);
  const afterUnique = unique(after);
  const deltas = new Map<number, number>();
  let shared = false;
  for (const [line, beforeIndex] of beforeUnique) {
    const afterIndex = afterUnique.get(line);
    if (afterIndex === undefined) {
      continue;
    }
    shared = true;
    const delta = afterIndex - beforeIndex;
    deltas.set(delta, (deltas.get(delta) ?? 0) + 1);
  }
  if (!shared) {
    return undefined;
  }
  let best: number | undefined;
  for (const [delta, count] of deltas) {
    if (best === undefined) {
      best = delta;
      continue;
    }
    const bestCount = deltas.get(best) ?? 0;
    if (count > bestCount || (count === bestCount && (delta === 0 || Math.abs(delta) < Math.abs(best)))) {
      best = delta;
    }
  }
  return best;
}
