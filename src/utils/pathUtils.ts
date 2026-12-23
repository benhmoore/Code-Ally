/**
 * Path utilities for resolving and normalizing file paths
 */

import * as path from 'path';
import { homedir } from 'os';
import * as fs from 'fs';
import { isImageFile } from './imageUtils.js';

/**
 * Resolve a file path to an absolute path
 *
 * Handles:
 * - Relative paths (resolved relative to cwd)
 * - Absolute paths (returned as-is)
 * - Tilde expansion (~/... becomes home directory)
 *
 * @param pathStr - The path to resolve
 * @param basePath - Optional base path for relative paths (defaults to cwd)
 * @returns Absolute path
 */
export function resolvePath(pathStr: string, basePath?: string): string {
  const expanded = expandHome(pathStr);
  return path.isAbsolute(expanded) ? expanded : path.join(basePath ?? process.cwd(), expanded);
}

/** The home folder in place of the `~` that a shell would replace. */
export const expandHome = (typed: string): string =>
  typed === '~' || typed.startsWith('~/') ? path.join(homedir(), typed.slice(1)) : typed;

/** The path that links lead to, or the path itself when nothing is there. */
export function canonicalPath(absolutePath: string): string {
  try {
    return fs.realpathSync(absolutePath);
  } catch {
    return absolutePath;
  }
}

/** The path that links lead to of a directory that has to be there. Rejects in words for whoever typed it. */
export async function findDirectory(pathStr: string, basePath?: string): Promise<string> {
  let directory: string;
  try {
    directory = await fs.promises.realpath(resolvePath(pathStr, basePath));
  } catch (error) {
    throw new Error(`There is no directory ${pathStr}`, { cause: error });
  }
  if (!(await fs.promises.stat(directory)).isDirectory()) throw new Error(`${pathStr} is not a directory`);
  try {
    await fs.promises.access(directory, fs.constants.R_OK);
  } catch (error) {
    throw new Error(`${pathStr} cannot be read`, { cause: error });
  }
  return directory;
}

export type PathKind = 'file' | 'directory' | 'image';

/** What an existing path leads to, or undefined when nothing is there that can be read. */
export function classifyPath(pathStr: string): PathKind | undefined {
  try {
    if (fs.statSync(resolvePath(pathStr)).isDirectory()) return 'directory';
    return isImageFile(pathStr) ? 'image' : 'file';
  } catch {
    return undefined;
  }
}

/** `~` under home, otherwise absolute. For a place that is not read from the project, such as the project itself. */
export function homePath(file: string, home = homedir()): string {
  if (file === home) return '~';
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

/** Relative inside the project, `~` under home, otherwise absolute. */
export function displayPath(file: string, { cwd = process.cwd(), home = homedir() } = {}): string {
  if (!path.isAbsolute(file)) return file;
  const inProject = path.relative(cwd, file);
  if (!inProject) return '.';
  if (inProject !== '..' && !inProject.startsWith(`..${path.sep}`) && !path.isAbsolute(inProject)) return inProject;
  return homePath(file, home);
}
