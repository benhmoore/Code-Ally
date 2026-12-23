import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { getProjectInstructionsFile, resolveProjectInstructionFiles } from '../config/paths.js';

/** Add a note to the instructions the agent reads for a project. Returns the name of the file. */
export function saveMemory(note: string, directory = process.cwd()): string {
  // The last one found is the one that is read; a project without any gets the native one.
  const file = resolveProjectInstructionFiles(directory).at(-1) ?? getProjectInstructionsFile(directory);
  const existing = existsSync(file) ? readFileSync(file, 'utf-8').trimEnd() : '';
  writeFileSync(file, `${existing && `${existing}\n`}- ${note}\n`, 'utf-8');
  return basename(file);
}
