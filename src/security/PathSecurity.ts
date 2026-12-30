/**
 * PathSecurity - Path traversal detection and validation utilities
 *
 * Provides security checks to prevent path traversal attacks and
 * restrict operations to the current working directory.
 *
 * Based on Python implementation: code_ally/trust.py
 */

import path from 'path';
import { cwd } from 'process';
import os from 'os';
import { logger } from '../services/Logger.js';
import { PERMISSION_MESSAGES } from '../config/constants.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { getProjectSessionsDir, getProjectPlansDir } from '../config/paths.js';
import { realpath, lstat } from 'node:fs/promises';
import { isUserReferencedPath } from './UserReferencedPaths.js';
import { isTemporaryPath } from './TemporaryPaths.js';

/**
 * Check if a path is within a parent directory (handles path boundary correctly)
 * Avoids prefix attacks where '/tmpfile' would match '/tmp' with naive startsWith
 */
function isPathWithinDirectory(childPath: string, parentPath: string): boolean {
  return childPath === parentPath || childPath.startsWith(parentPath + path.sep);
}

/** Resolve symlinks for the nearest existing ancestor of a path. */
async function canonicalizePath(inputPath: string): Promise<string> {
  const absolute = path.resolve(inputPath);
  const missing: string[] = [];
  let existing = absolute;

  while (true) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }

  return path.join(await realpath(existing), ...missing);
}

/**
 * Extra roots granted by the harness itself, beyond the project and its
 * configured directories.
 *
 * This exists because the test suite runs tools against isolated `mkdtemp`
 * directories. It replaces a `process.env.VITEST` check that sat inside this
 * function: an environment variable is set by whoever launched the process, so
 * it let anything that could influence the environment widen the filesystem
 * boundary. Granting a root now requires executing a call in-process, and
 * nothing in production does.
 */
let extraAllowedRoots: readonly string[] = [];

/**
 * Grant additional allowed roots. Intended for test setup only — see
 * `vitest.setup.ts`, the single caller. Production authorization comes from the
 * project directory, the configured temp directory, and the user's explicitly
 * added directories.
 * @testonly
 */
export function setExtraAllowedRoots(roots: readonly string[]): void {
  extraAllowedRoots = [...roots];
}

export interface PathAccessOptions {
  /**
   * `read` additionally admits files and directories the user referenced in
   * their own message (see UserReferencedPaths) and the user's temporary
   * directory (see TemporaryPaths). Defaults to `write`.
   */
  access?: 'read' | 'write';
}

/** Whether the path the OS will actually use, after following symlinks, is one the agent may touch. */
export async function isPathWithinAllowedDirectories(
  checkPath: string,
  options: PathAccessOptions = {}
): Promise<boolean> {
  if (!checkPath || checkPath.startsWith('~')) return false;

  try {
    const canonicalPath = await canonicalizePath(checkPath);
    if (options.access === 'read' && (isUserReferencedPath(canonicalPath) || isTemporaryPath(canonicalPath))) return true;
    const roots = [cwd(), getProjectSessionsDir(), getProjectPlansDir(), ...extraAllowedRoots];

    try {
      const registry = ServiceRegistry.getInstance();
      const additional = registry.get('additional_dirs_manager');
      roots.push(...(additional?.getAdditionalDirectories() ?? []));

      const configManager = registry.get('config_manager');
      const tempDir = configManager?.getConfig().temp_directory;
      if (tempDir && isSafeTempDirectory(tempDir)) roots.push(tempDir);
    } catch (error) {
      logger.debug(`Could not resolve configured path roots: ${error}`);
    }

    for (const root of roots) {
      const canonicalRoot = await canonicalizePath(root).catch(() => path.resolve(root));
      if (isPathWithinDirectory(canonicalPath, canonicalRoot)) return true;
    }
    return false;
  } catch (error) {
    logger.debug(`Error resolving canonical path '${checkPath}': ${error}`);
    return false;
  }
}

export async function assertPathWithinAllowedDirectories(
  checkPath: string,
  options: PathAccessOptions = {}
): Promise<void> {
  if (!await isPathWithinAllowedDirectories(checkPath, options)) {
    throw new DirectoryTraversalError(
      `Access denied: '${checkPath}' resolves outside the allowed project directories. Only the user can grant access: `
      + ((options.access === 'read' ? 'by naming the path in a message, or ' : '') + 'with /dirs add <folder>.')
    );
  }
}

/**
 * Validate that a temp directory is in a safe location
 *
 * @param tempDir Temp directory path to validate
 * @returns true if temp directory is in a safe location, false otherwise
 */
function isSafeTempDirectory(tempDir: string): boolean {
  try {
    const absTempDir = path.resolve(tempDir);
    const systemTmpDir = path.resolve(os.tmpdir());
    const homeDir = path.resolve(os.homedir());
    const workingDir = path.resolve(cwd());

    // Allow if within system temp directory
    if (isPathWithinDirectory(absTempDir, systemTmpDir)) {
      return true;
    }

    // Allow if under /tmp or /var/tmp on Unix systems
    if (process.platform !== 'win32') {
      if (isPathWithinDirectory(absTempDir, '/tmp') || isPathWithinDirectory(absTempDir, '/var/tmp')) {
        return true;
      }
    }

    // Allow if under user's home directory
    if (isPathWithinDirectory(absTempDir, homeDir)) {
      return true;
    }

    // Allow if under current working directory
    if (isPathWithinDirectory(absTempDir, workingDir)) {
      return true;
    }

    // Not in a safe location
    return false;
  } catch (error) {
    logger.debug(`Error validating temp directory: ${error}`);
    return false;
  }
}

/**
 * Custom error for directory traversal attempts
 */
export class DirectoryTraversalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectoryTraversalError';
  }
}

/**
 * The user said no. It ends the turn: what happens next is theirs to say.
 */
export class PermissionDeniedError extends Error {
  /** What the conversation shows when the turn ends here. */
  readonly notice: string = PERMISSION_MESSAGES.USER_FACING_DENIAL;

  constructor(message: string = PERMISSION_MESSAGES.GENERIC_DENIAL) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
}

/** The user turned the plan down without giving feedback the model could act on. */
export class PlanRejectedError extends PermissionDeniedError {
  override readonly notice = PERMISSION_MESSAGES.USER_FACING_PLAN_REJECTION;

  constructor() {
    super(PERMISSION_MESSAGES.PLAN_REJECTION);
    this.name = 'PlanRejectedError';
  }
}

export const PERMISSION_INTERRUPTED = 'Permission request interrupted';

/**
 * The request was abandoned because its turn was interrupted. It ends the turn
 * as a denial does, but nobody refused the operation and it must not be
 * reported as though they had.
 */
export class PermissionInterruptedError extends PermissionDeniedError {
  constructor(message: string = PERMISSION_INTERRUPTED) {
    super(message);
    this.name = 'PermissionInterruptedError';
  }
}

/** A non-interactive policy decision, distinct from a human denying a prompt. */
export class PolicyDeniedError extends PermissionDeniedError {
  readonly code = 'policy_denied';

  constructor(
    message: string,
    public readonly rule: string,
    public readonly alternatives: readonly string[] = []
  ) {
    super(message);
    this.name = 'PolicyDeniedError';
  }
}

/**
 * The user has not answered a permission prompt within the soft timeout. This
 * is deliberately not a PermissionDeniedError: nothing was denied, so it must
 * not interrupt the turn. The prompt stays open and the model decides whether
 * to take another route or re-issue the same call to keep waiting.
 */
export class PermissionPendingError extends Error {
  readonly code = 'permission_pending';

  constructor(
    message: string,
    public readonly waitedMs: number,
    /** Why the operation needed approval, when the policy said. */
    public readonly reason?: string
  ) {
    super(message);
    this.name = 'PermissionPendingError';
  }
}

export function isPermissionPendingError(error: unknown): error is PermissionPendingError {
  return error instanceof PermissionPendingError;
}

/**
 * Type guard to check if an error is a PermissionDeniedError
 *
 * @param error Error to check
 * @returns true if error is a PermissionDeniedError
 */
export function isPermissionDeniedError(error: unknown): error is PermissionDeniedError {
  return error instanceof PermissionDeniedError;
}

/** How a permission failure is reported on the tool call it ended. */
export function permissionErrorType(error: PermissionDeniedError): 'interrupted' | 'permission_denied' {
  return error instanceof PermissionInterruptedError ? 'interrupted' : 'permission_denied';
}

export function isPolicyDeniedError(error: unknown): error is PolicyDeniedError {
  return error instanceof PolicyDeniedError;
}
