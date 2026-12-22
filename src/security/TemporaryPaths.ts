/**
 * Read access to the user's temporary directory, where macOS keeps new
 * screenshots and other programs leave files the user asks about.
 *
 * Like UserReferencedPaths this only admits reads. Auto mode still asks before
 * the model reads a temporary file the user did not name. `$TMPDIR` comes from the
 * environment, so its value is trusted only when it is inside a directory the
 * system reserves for temporary files; it cannot be used to open up `/etc` or
 * the home directory.
 */

import os from 'node:os';
import path from 'node:path';
import { realpathSync } from 'node:fs';

const SYSTEM_TEMP_PARENTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
/** Shared by every user on macOS; only the per-user directory inside is a temp directory. */
const NOT_ITSELF_TEMPORARY = new Set(['/var/folders', '/private/var/folders']);

const isWithin = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent + path.sep);

function temporaryRoot(): string | null {
  try {
    const root = realpathSync(os.tmpdir());
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA;
      return localAppData && isWithin(root, path.join(realpathSync(localAppData), 'Temp')) ? root : null;
    }
    if (NOT_ITSELF_TEMPORARY.has(root)) return null;
    return SYSTEM_TEMP_PARENTS.some(parent => isWithin(root, parent)) ? root : null;
  } catch {
    return null;
  }
}

/** Whether a canonical path (symlinks resolved) is in the user's temporary directory. */
export function isTemporaryPath(canonicalPath: string): boolean {
  const root = temporaryRoot();
  return root !== null && isWithin(canonicalPath, root);
}
