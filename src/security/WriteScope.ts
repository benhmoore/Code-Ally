/**
 * The files and folders one delegated agent may edit.
 *
 * Covers Ally's own edit tools, whose targets are known before they run. Shell
 * commands and external tools do not declare what they write, so they are not
 * covered.
 */
import path from 'node:path';
import { resolvePath } from '../utils/pathUtils.js';
import { isWithin, resolveCanonicalPath } from './WorkspaceActionPaths.js';

export class WriteScope {
  private constructor(
    private readonly directory: string,
    /** Canonical paths. A folder covers everything below it. */
    private readonly roots: readonly string[]
  ) {}

  static async create(paths: readonly string[], directory = process.cwd()): Promise<WriteScope> {
    const roots = await Promise.all(paths.map(async value => {
      const root = value.trim() && !value.includes('*') && await resolveCanonicalPath(path.normalize(resolvePath(value.trim(), directory)));
      if (!root) throw new Error(`Cannot limit edits to "${value}". Use existing or new file and folder paths, without wildcards.`);
      return root;
    }));
    return new WriteScope(await resolveCanonicalPath(directory) ?? directory, roots);
  }

  /** The first target this scope does not cover. Links are followed to where the edit would land. */
  async firstOutside(targets: readonly string[]): Promise<string | undefined> {
    for (const target of targets) {
      const canonical = await resolveCanonicalPath(path.normalize(resolvePath(target)));
      if (!canonical || !this.roots.some(root => isWithin(root, canonical))) return target;
    }
    return undefined;
  }

  /** A path both scopes cover, if any. */
  sharedWith(other: WriteScope): string | undefined {
    for (const mine of this.roots) {
      for (const theirs of other.roots) {
        if (isWithin(mine, theirs)) return this.label(theirs);
        if (isWithin(theirs, mine)) return this.label(mine);
      }
    }
    return undefined;
  }

  describe(): string {
    return this.roots.map(root => this.label(root)).join(', ');
  }

  private label(target: string): string {
    return isWithin(this.directory, target) ? path.relative(this.directory, target) || '.' : target;
  }
}
