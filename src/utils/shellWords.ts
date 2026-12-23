/**
 * The words of a command line, split and unquoted the way a POSIX shell does.
 * Nothing is run and nothing is expanded, so `$HOME` stays as it is written.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    const next = line[at + 1];
    if (quote === "'") {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '\\' && next !== undefined && (!quote || '"\\$`'.includes(next))) {
      word = (word ?? '') + next;
      at++;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      // Two quotes with nothing in them are a word.
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? '') + char;
    }
  }
  if (quote) throw new Error(`A ${quote} is not closed`);
  if (word !== undefined) words.push(word);
  return words;
}

/** A word as it has to be written for a shell to read it back. */
const quoted = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;

/** The command line that `shellWords` splits into these words. */
export const commandLine = (words: readonly string[]): string => words.map(quoted).join(' ');
