import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A test that forgets to isolate itself must not write to the settings and
 * sessions of the person who runs it. The workers inherit the variable.
 */
export default function setup(): () => void {
  const directory = mkdtempSync(join(tmpdir(), 'ally-tests-'));
  process.env.ALLY_DATA_DIR = directory;
  return () => { rmSync(directory, { recursive: true, force: true }); };
}
