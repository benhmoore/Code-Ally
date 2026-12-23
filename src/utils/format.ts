/** Counts, sizes, names and lists of facts as the user reads them. */

/** Between facts that share a line. */
export const SEPARATOR = ' · ';

/** What there is to say, the most important first. What does not apply is left empty. */
export type Facts = readonly (string | 0 | false | null | undefined)[];

/** Facts on one line, without the ones that are empty. */
export const joined = (...facts: Facts): string =>
  facts.filter(Boolean).join(SEPARATOR);

export const plural = (count: number, noun: string, nouns = `${noun}s`): string =>
  `${count.toLocaleString('en-US')} ${count === 1 ? noun : nouns}`;

/** `math-expert` as `Math Expert`, for tools and agents without a name of their own. */
export const formatDisplayName = (name: string): string =>
  name.split(/[-_]/).map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');

/** `512 B`, `100 KB`, `4.1 GB` */
export function fileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${units[unit]}`;
}
