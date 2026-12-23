/** What `/project init` writes to ALLY.md, and writing it without losing what is there. */
import { readFile, realpath } from 'node:fs/promises';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { isFileNotFoundError } from '../utils/errorUtils.js';

export interface ProjectDescription {
  name: string;
  description?: string;
  language?: string;
  setup: readonly string[];
  build: readonly string[];
  test: readonly string[];
  formatter?: string;
  linter?: string;
}

const commands = (title: string, lines: readonly string[]) =>
  lines.length ? [`### ${title}`, ['```bash', ...lines, '```'].join('\n')] : [];

/** Only what was entered. A heading with nothing under it would only take room in every conversation. */
function section({ name, description, language, setup, build, test, formatter, linter }: ProjectDescription): string {
  const facts = (...entries: [string, string | undefined][]) =>
    entries.flatMap(([label, value]) => value ? [`**${label}**: ${value}`] : []).join('\n');
  const style = facts(['Formatter', formatter], ['Linter', linter]);
  return [
    '## Project information',
    facts(['Name', name], ['Primary language', language], ['Description', description]),
    ...commands('Environment setup', setup),
    ...commands('Build', build),
    ...commands('Testing', test),
    ...(style ? ['### Code style', style] : []),
  ].join('\n\n') + '\n';
}

export const newInstructions = (project: ProjectDescription): string =>
  `# ALLY.md\n\nThis file provides project-specific guidance to Code Ally when working with this codebase.\n\n${section(project)}`;

/** What is there already stays exactly as it is. */
export function withSection(existing: string, project: ProjectDescription): string {
  const gap = !existing || existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return existing + gap + section(project);
}

/** The instructions as they are, or undefined when there is no file. */
export async function readInstructions(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf-8');
  } catch (error) {
    if (isFileNotFoundError(error)) return undefined;
    throw error;
  }
}

/** Write the file, unless it is no longer what `previous` says it was. */
export async function writeInstructions(file: string, previous: string | undefined, content: string): Promise<void> {
  if (await readInstructions(file) !== previous) {
    throw new Error('ALLY.md changed in the meantime. Go back and look at it again');
  }
  if (previous === undefined) return atomicWriteFile(file, content, { mode: 0o644, overwrite: false });
  // Replacing a link would leave the file it points to behind.
  return atomicWriteFile(await realpath(file), content);
}
