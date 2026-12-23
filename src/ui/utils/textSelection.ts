/** Turns rendered rows and a cell range into highlighted spans and copied text. */

import stringWidth from 'string-width';
import { readCopyMark, type CopyMark } from '../contexts/CopyMarksContext.js';

export interface Cell {
  text: string;
  column: number;
  width: number;
  mark?: CopyMark;
}
export type CellRow = readonly Cell[];

/** Rows of one entry, with the column its text starts at. */
export interface RenderedText {
  rows: readonly CellRow[];
  indent: number;
}

/** Cells to take from one row. Both columns are included. */
export interface RowRange {
  text: RenderedText;
  row: number;
  from: number;
  to: number;
}

export interface Span {
  row: number;
  column: number;
  text: string;
}

/** The cell images are drawn into, see terminalGraphics. */
const IMAGE_CELL = '\u{10EEEE}';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ESCAPES = /\x1b\[([\d;:]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function markAfter(parameters: string, current: CopyMark | undefined): CopyMark | undefined {
  const codes = parameters.split(/[;:]/).map(Number);
  let mark = current;
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (code === 38 || code === 48) {
      const rgb = codes[i + 1] === 2;
      if (code === 48) mark = rgb ? readCopyMark(codes[i + 2]!, codes[i + 3]!, codes[i + 4]!) : undefined;
      i += rgb ? 4 : 2;
    } else if (code === 0 || code === 49 || (code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      mark = undefined;
    }
  }
  return mark;
}

/** Split rendered output into cells. */
export function parseRendered(output: string): RenderedText {
  let mark: CopyMark | undefined;
  const rows = output.split('\n').map(line => {
    const cells: Cell[] = [];
    let column = 0;
    const add = (text: string) => {
      for (const { segment } of graphemes.segment(text)) {
        // Ink gives a tab one cell.
        const width = segment === '\t' ? 1 : stringWidth(segment);
        if (width === 0) continue;
        cells.push({ text: segment, column, width, mark: segment.startsWith(IMAGE_CELL) ? { kind: 'decoration' } : mark });
        column += width;
      }
    };
    let at = 0;
    for (const match of line.matchAll(ESCAPES)) {
      add(line.slice(at, match.index));
      at = match.index + match[0].length;
      if (match[2] === 'm') mark = markAfter(match[1]!, mark);
    }
    add(line.slice(at));
    return cells;
  });
  const starts = rows.flatMap(row => row.find(cell => isText(cell) && cell.text !== ' ')?.column ?? []);
  return { rows, indent: starts.length ? Math.min(...starts) : 0 };
}

const isText = (cell: Cell) => cell.mark?.kind !== 'decoration' && cell.mark?.kind !== 'rule';
const isRule = (row: CellRow) => row.some(cell => cell.mark?.kind === 'rule');

/** The cells of a row that are worth copying, without layout indentation, decoration or padding. */
function contentCells({ text, row, from, to }: RowRange): Cell[] {
  const cells = text.rows[row] ?? [];
  const gutter = cells.find(cell => !isText(cell))?.column ?? 0;
  const kept = cells.filter(cell => isText(cell) && cell.column + cell.width > from && cell.column <= to
    && (cell.text !== ' ' || cell.mark || cell.column >= Math.max(text.indent, gutter)));
  while (kept.length && kept.at(-1)!.text === ' ' && !kept.at(-1)!.mark) kept.pop();
  return kept;
}

const lineOf = (cell: Cell | undefined) => cell?.mark?.kind === 'line' ? cell.mark : undefined;

/** Whether the row below continues the same logical line. */
export function continuesBelow({ rows }: RenderedText, row: number): boolean {
  const end = lineOf(rows[row]?.findLast(cell => lineOf(cell)));
  return end !== undefined && end.id === lineOf(rows[row + 1]?.find(cell => lineOf(cell)))?.id;
}

/** The text of consecutive rows. Rows that wrapping split are joined again. */
export function selectedText(ranges: readonly RowRange[]): string {
  const lines: string[] = [];
  let previous: RowRange | undefined;
  for (const range of ranges) {
    if (isRule(range.text.rows[range.row] ?? [])) continue;
    const cells = contentCells(range);
    if (previous?.text === range.text && previous.row === range.row - 1 && continuesBelow(range.text, previous.row)) {
      const start = cells.findIndex(cell => lineOf(cell));
      const continuation = start < 0 ? [] : cells.slice(start);
      lines[lines.length - 1] += (lineOf(continuation[0])?.spaced ? ' ' : '') + continuation.map(cell => cell.text).join('');
    } else {
      lines.push(cells.map(cell => cell.text).join(''));
    }
    previous = range;
  }
  const trimmed = lines.map(line => line.trimEnd());
  while (trimmed[0] === '') trimmed.shift();
  while (trimmed.at(-1) === '') trimmed.pop();
  return trimmed.join('\n');
}

/** What to highlight in a row: exactly the cells that will be copied. */
export function highlightSpan(range: RowRange): Span | undefined {
  const cells = range.text.rows[range.row] ?? [];
  if (isRule(cells)) return undefined;
  const kept = contentCells(range);
  const first = kept[0];
  // An empty row shows one cell, so that it is visibly part of the selection.
  if (!first) {
    return range.from > range.text.indent ? undefined : { row: range.row, column: range.text.indent, text: ' ' };
  }
  const last = kept.at(-1)!;
  return {
    row: range.row,
    column: first.column,
    text: cells.filter(cell => cell.column >= first.column && cell.column <= last.column).map(cell => cell.text).join(''),
  };
}

/** The cells to read in a row, and what separates them from the row before when it continues that one. */
const readableCells = (row: CellRow) => row.filter(cell => cell.mark?.kind !== 'decoration');

/** Every place where the text is drawn, in upper or lower case, also across rows that wrapping split. */
export function findOccurrences(text: RenderedText, needle: string): Span[][] {
  const wanted = needle.toLowerCase();
  if (!wanted) return [];
  const found: Span[][] = [];
  for (let row = 0; row < text.rows.length;) {
    let line = '';
    /** The cell of every character. A space that wrapping dropped has none. */
    const places: ({ cell: Cell; row: number } | undefined)[] = [];
    do {
      const cells = readableCells(text.rows[row]!);
      const start = line ? cells.findIndex(lineOf) : 0;
      if (line && lineOf(cells[start])?.spaced) {
        line += ' ';
        places.push(undefined);
      }
      for (const cell of cells.slice(start)) {
        const shown = cell.text.toLowerCase();
        line += shown;
        places.push(...Array(shown.length).fill({ cell, row }));
      }
    } while (continuesBelow(text, row++));
    for (let at = line.indexOf(wanted); at >= 0; at = line.indexOf(wanted, at + wanted.length)) {
      const spans: Span[] = [];
      for (const { cell, row } of new Set(places.slice(at, at + wanted.length).filter(place => place !== undefined))) {
        const last = spans.at(-1);
        if (last?.row === row) last.text += cell.text;
        else spans.push({ row, column: cell.column, text: cell.text });
      }
      found.push(spans);
    }
  }
  return found;
}

/** All text of the first row that has any. */
export function firstRowSpan({ rows }: RenderedText): Span | undefined {
  const row = rows.findIndex(cells => cells.some(cell => cell.text !== ' '));
  const cells = rows[row] ?? [];
  const first = cells.find(cell => cell.text !== ' ');
  return first && {
    row, column: first.column,
    text: cells.filter(cell => cell.column >= first.column).map(cell => cell.text).join('').trimEnd(),
  };
}

/** Characters a double click takes together, so that paths, flags and identifiers come whole. */
const WORD = /^[\p{L}\p{M}\p{N}_\-+~./\\@%]/u;

/** Columns of the word at a column, or the run of similar characters if it is not on one. */
export function wordAt(row: CellRow, column: number): { from: number; to: number } | undefined {
  const at = row.findIndex(cell => column >= cell.column && column < cell.column + cell.width);
  const clicked = row[at];
  if (!clicked || !isText(clicked)) return undefined;
  const kind = (cell: Cell | undefined) => !cell || !isText(cell) ? undefined
    : cell.text === ' ' ? 'space' : WORD.test(cell.text) ? 'word' : cell.text;
  const wanted = kind(clicked);
  let start = at;
  let end = at;
  while (kind(row[start - 1]) === wanted) start--;
  while (kind(row[end + 1]) === wanted) end++;
  // A sentence's full stop is not part of its last word.
  while (wanted === 'word' && end > at && row[end]!.text === '.') end--;
  return { from: row[start]!.column, to: row[end]!.column };
}
