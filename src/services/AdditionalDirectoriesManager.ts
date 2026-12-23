/**
 * AdditionalDirectoriesManager - Expanded scope directory management
 *
 * Manages additional working directories outside the main CWD to expand
 * Ally's accessible scope. Provides validation and tracking of directories
 * that are explicitly added to the accessible scope.
 */

import { resolve, sep } from 'path';
import { formatError } from '../utils/errorUtils.js';
import { canonicalPath, findDirectory, resolvePath } from '../utils/pathUtils.js';
import { homePath } from '../ui/theme/format.js';

export interface DirectoryResult {
  success: boolean;
  message: string;
  /** The absolute path that was added or removed. Left out when nothing changed. */
  path?: string;
}

const refused = (message: string): DirectoryResult => ({ success: false, message });

/**
 * AdditionalDirectoriesManager manages directories that extend Ally's scope
 * beyond the current working directory
 */
export class AdditionalDirectoriesManager {
  private additionalDirectories: Set<string> = new Set();
  private readonly initialWorkingDirectory: string;

  constructor() {
    // Capture initial working directory for consistency
    this.initialWorkingDirectory = process.cwd();
  }

  /**
   * Add a directory, by the path that its links lead to. Adding one that Ally
   * can reach already succeeds and changes nothing.
   */
  async addDirectory(typed: string): Promise<DirectoryResult> {
    let directory: string;
    try {
      directory = await findDirectory(typed);
    } catch (error) {
      return refused(formatError(error));
    }
    const shown = homePath(directory);
    const workspace = this.initialWorkingDirectory;
    if (directory === workspace || directory.startsWith(workspace + sep)) {
      return { success: true, message: `${typed} is in this project already` };
    }
    if (this.additionalDirectories.has(directory)) return { success: true, message: `${shown} was added already` };
    this.additionalDirectories.add(directory);
    return { success: true, message: `Added ${shown}`, path: directory };
  }

  /** Remove a directory, also by a link to it, and also when it no longer exists. */
  removeDirectory(typed: string): DirectoryResult {
    const path = resolve(resolvePath(typed));
    const directory = [path, canonicalPath(path)].find(candidate => this.additionalDirectories.has(candidate));
    if (directory === undefined) return refused(`${typed} was not added. Use /dirs to see what was.`);
    this.additionalDirectories.delete(directory);
    return { success: true, message: `Removed ${homePath(directory)}`, path: directory };
  }

  /**
   * Get list of all additional directories
   *
   * @returns Array of absolute directory paths
   */
  getAdditionalDirectories(): string[] {
    return Array.from(this.additionalDirectories);
  }

  /**
   * Check if a path is within any additional directory
   *
   * @param absolutePath - Absolute path to check
   * @returns True if path is within any additional directory
   */
  isPathInAdditionalDirectory(absolutePath: string): boolean {
    if (!absolutePath || !this.additionalDirectories.size) {
      return false;
    }

    try {
      const normalizedPath = resolve(absolutePath);

      for (const dir of this.additionalDirectories) {
        // Check if path is exactly the directory or within it
        if (
          normalizedPath === dir ||
          normalizedPath.startsWith(dir + sep)
        ) {
          return true;
        }
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Clear all additional directories
   */
  clear(): void {
    this.additionalDirectories.clear();
  }

  /**
   * Get display paths for UI (abbreviate home directory with ~)
   *
   * @returns Array of display-friendly paths
   */
  getDisplayPaths(): string[] {
    return Array.from(this.additionalDirectories, path => homePath(path));
  }
}
