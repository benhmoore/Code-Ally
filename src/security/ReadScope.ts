/** The one folder a delegated agent may read, and what in it that it may not. */
import { displayPath } from '../utils/pathUtils.js';
import { isWithin, resolveCanonicalPath } from './WorkspaceActionPaths.js';

export class ReadScope {
  private constructor(
    /** Canonical paths. */
    private readonly directory: string,
    private readonly excluded: readonly string[],
  ) {}

  static async create(directory: string, excluded: readonly string[] = []): Promise<ReadScope> {
    const [root, ...without] = await Promise.all([directory, ...excluded].map(async entry => await resolveCanonicalPath(entry) ?? entry));
    return new ReadScope(root!, without);
  }

  /** Links are followed to the file that would be read. */
  async covers(absolutePath: string): Promise<boolean> {
    const canonical = await resolveCanonicalPath(absolutePath);
    return !!canonical && isWithin(this.directory, canonical) && !this.excluded.some(left => isWithin(left, canonical));
  }

  /** Why a path may not be read, or nothing when it may. */
  async refusal(absolutePath: string): Promise<string | undefined> {
    return await this.covers(absolutePath) ? undefined
      : `Access denied: ${displayPath(absolutePath)} is not among the files this agent may read, which are in ${displayPath(this.directory)}`;
  }

  /** What is left of the files that a search found. */
  async filter<T>(found: readonly T[], pathOf: (item: T) => string): Promise<T[]> {
    const covered = await Promise.all(found.map(item => this.covers(pathOf(item))));
    return found.filter((_, index) => covered[index]);
  }
}
