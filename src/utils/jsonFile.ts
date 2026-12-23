/**
 * A JSON file that Ally keeps in its data folder. No file means that nothing
 * was saved yet. A file that is there and cannot be read is never taken for
 * that, and nothing is written over it.
 */
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '../services/Logger.js';
import { atomicWriteFile } from './atomicFile.js';
import { formatError } from './errorUtils.js';
import { displayPath } from './pathUtils.js';
import { UserError } from './UserError.js';
import { SchemaTooNewError } from './versionedStore.js';

export class UnreadableFileError extends UserError {
  constructor(file: string, cause: unknown) {
    super(`${displayPath(file)} cannot be read: ${formatError(cause)}. It was left as it is. Repair it, or move it away to start afresh.`, { cause });
  }
}

export class JsonFile<T extends object> {
  constructor(
    readonly path: string,
    /** Makes sure that the contents are what is expected, or throws. */
    private readonly parse: (contents: unknown) => T,
    private readonly mode?: number,
  ) {}

  /** What was saved, or undefined when nothing was. */
  async read(): Promise<T | undefined> {
    try {
      return this.parse(JSON.parse(await fs.readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      // A file of a newer version is in order, and says so itself.
      if (error instanceof SchemaTooNewError) throw error;
      throw new UnreadableFileError(this.path, error);
    }
  }

  async write(contents: T): Promise<void> {
    await this.read();
    await fs.mkdir(dirname(this.path), { recursive: true });
    await atomicWriteFile(this.path, JSON.stringify(contents, null, 2), { mode: this.mode });
  }

  /**
   * Like `read`, for what nobody opens and Ally can do without. A damaged file
   * is kept under another name, so that a new one can take its place.
   */
  async readOrSetAside(): Promise<T | undefined> {
    try {
      return await this.read();
    } catch (error) {
      if (!(error instanceof UnreadableFileError)) throw error;
      const kept = `${this.path}.damaged-${Date.now()}`;
      await fs.rename(this.path, kept);
      logger.warn(`${error.message} It is now ${displayPath(kept)}.`);
      return undefined;
    }
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function assertEntries(entries: object, where: string): void {
  const odd = Object.entries(entries).find(([, entry]) => typeof entry !== 'object' || entry === null);
  if (odd) throw new Error(`entry ${odd[0]} of ${where} is not an object`);
}

/** An object whose lists and maps hold objects, so that nobody stumbles over an entry later on. */
export function objectWith<T extends object>(parts: Readonly<Record<string, 'list' | 'map'>> = {}): (contents: unknown) => T {
  return contents => {
    if (!isObject(contents)) throw new Error('it does not hold an object');
    for (const [name, kind] of Object.entries(parts)) {
      const part = contents[name];
      if (kind === 'list' ? !Array.isArray(part) : !isObject(part)) throw new Error(`"${name}" is not a ${kind}`);
      assertEntries(part as object, `"${name}"`);
    }
    return contents as T;
  };
}

/** Objects by name. */
export function mapOf<T extends Record<string, object>>(contents: unknown): T {
  if (!isObject(contents)) throw new Error('it does not hold an object');
  assertEntries(contents, 'the file');
  return contents as T;
}
