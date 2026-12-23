/** Counts, paths and shortened text as the user reads them. */
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';

export const plural = (count: number, noun: string, nouns = `${noun}s`): string =>
  `${count.toLocaleString('en-US')} ${count === 1 ? noun : nouns}`;

/** `math-expert` as `Math Expert`, for tools and agents without a name of their own. */
export const formatDisplayName = (name: string): string =>
  name.split(/[-_]/).map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');

/** `512 B`, `4.1 GB` */
export function fileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${unit ? (bytes / 1024 ** unit).toFixed(1) : bytes} ${units[unit]}`;
}

/** `~` under home, otherwise absolute. For a place that is not read from the project, such as the project itself. */
export function homePath(path: string, home = homedir()): string {
  if (path === home) return '~';
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/** Relative inside the project, `~` under home, otherwise absolute. */
export function displayPath(path: string, { cwd = process.cwd(), home = homedir() } = {}): string {
  if (!isAbsolute(path)) return path;
  const inProject = relative(cwd, path);
  if (!inProject) return '.';
  if (inProject !== '..' && !inProject.startsWith(`..${sep}`) && !isAbsolute(inProject)) return inProject;
  return homePath(path, home);
}

/** The end of a text, as much as fits. */
function lastCells(text: string, width: number): string {
  let kept = '';
  let used = 0;
  for (const character of Array.from(text).reverse()) {
    used += visibleLength(character);
    if (used > width) break;
    kept = character + kept;
  }
  return kept;
}

/** Shorten from the middle. A path keeps its file name while there is room for it. */
export function truncateMiddle(text: string, width: number): string {
  if (visibleLength(text) <= width) return text;
  if (width <= 1) return width === 1 ? '…' : '';
  const room = width - 1;
  const name = text.slice(text.lastIndexOf('/', text.length - 2));
  const end = name.startsWith('/') && visibleLength(name) <= room ? Math.max(visibleLength(name), Math.floor(room / 2))
    : Math.floor(room / 2);
  const tail = lastCells(text, end);
  return `${truncateAnsiToWidth(text, room - visibleLength(tail), '')}…${tail}`;
}
