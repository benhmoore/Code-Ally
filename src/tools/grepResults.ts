/** Turns ripgrep's JSON event stream into matches whose lines keep their own file and number. */
import * as path from 'path';

export interface GrepLine {
  number: number;
  text: string;
  /** False for surrounding context. */
  matched: boolean;
}

export interface GrepMatch {
  /** Path as ripgrep reported it. */
  file: string;
  /** Matched lines with their context, in file order. */
  lines: GrepLine[];
}

/** One file's lines as the model sees them: "12:matched" or "13-context", as grep prints them. */
export interface GrepFileMatches {
  file: string;
  lines: string[];
}

export interface GrepOutput {
  matches: GrepMatch[];
  /** Files ripgrep read, whether or not they matched. */
  filesSearched: number;
}

/**
 * @param contextAfter the -A value, which decides whether context between two
 * matches belongs to the first or leads up to the second
 */
export function parseRipgrepJson(stdout: string, contextAfter: number): GrepOutput {
  const matches: GrepMatch[] = [];
  let filesSearched = 0;
  let current: GrepMatch | undefined;
  let leading: GrepLine[] = [];

  for (const row of stdout.split('\n')) {
    if (!row.trim()) continue;
    let event: any;
    try {
      event = JSON.parse(row);
    } catch {
      continue;
    }
    const { type, data } = event;
    if (type === 'summary') filesSearched = data.stats?.searches ?? 0;
    if (type === 'begin' || type === 'end') {
      current = undefined;
      leading = [];
    }
    // Paths and lines that are not valid UTF-8 arrive as bytes and cannot be quoted back.
    const file = data?.path?.text;
    const text = data?.lines?.text;
    if ((type !== 'match' && type !== 'context') || typeof file !== 'string' || typeof text !== 'string') continue;

    // A multiline match arrives as one event spanning several lines.
    const lines = text.replace(/\n$/, '').split('\n')
      .map((line: string, offset: number) => ({ number: data.line_number + offset, text: line, matched: type === 'match' }));
    if (type === 'match') {
      current = { file, lines: [...leading, ...lines] };
      leading = [];
      matches.push(current);
    } else {
      const lastMatched = current?.lines.findLast(line => line.matched)?.number;
      if (current && lastMatched !== undefined && data.line_number <= lastMatched + contextAfter) current.lines.push(...lines);
      else leading.push(...lines);
    }
  }
  return { matches, filesSearched };
}

export function groupByFile(matches: readonly GrepMatch[], displayPath: (file: string) => string): GrepFileMatches[] {
  const files = new Map<string, string[]>();
  for (const { file, lines } of matches) {
    const rendered = files.get(file) ?? [];
    rendered.push(...lines.map(line => `${line.number}${line.matched ? ':' : '-'}${line.text}`));
    files.set(file, rendered);
  }
  return [...files].map(([file, lines]) => ({ file: displayPath(file), lines }));
}

/** Relative to the working directory when inside it; tools accept both forms. */
export function pathFromCwd(file: string): string {
  const relative = path.relative(process.cwd(), file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) ? relative : file;
}
