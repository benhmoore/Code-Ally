import { formatError } from './errorUtils.js';
import { FileOwnership } from './FileOwnership.js';
import { logger } from '../services/Logger.js';

const RETRY_MS = 10;
/** A process that was suspended while it wrote must not keep the others from saving. */
const GIVE_UP_MS = 2000;

/**
 * Keeps other processes from changing the same files while one reads and
 * rewrites them. What this process does at once shares the lock, because it
 * orders its own operations. Where a lock cannot be had the operation still
 * runs: saving without one is better than not saving.
 */
export class ProcessLock {
  private holders = 0;
  private held?: Promise<FileOwnership | undefined>;
  private released: Promise<void> = Promise.resolve();

  /** The lock file is created when it is needed, and has to stay. */
  constructor(private readonly path: () => string) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.holders += 1;
    const held = this.held ??= this.released.then(() => this.acquire());
    try {
      await held;
      return await operation();
    } finally {
      this.holders -= 1;
      if (this.holders === 0) {
        this.held = undefined;
        this.released = held.then(ownership => ownership?.release());
        await this.released;
      }
    }
  }

  private async acquire(): Promise<FileOwnership | undefined> {
    const deadline = performance.now() + GIVE_UP_MS;
    try {
      while (performance.now() < deadline) {
        const ownership = await FileOwnership.acquire(this.path());
        if (ownership) return ownership;
        await new Promise(resolve => setTimeout(resolve, RETRY_MS));
      }
      logger.warn(`[LOCK] Went on without ${this.path()}, which another process holds`);
    } catch (error) {
      logger.debug(`[LOCK] Went on without ${this.path()}: ${formatError(error)}`);
    }
    return undefined;
  }
}
