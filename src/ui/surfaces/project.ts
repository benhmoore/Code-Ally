/** Describe the project in ALLY.md: from nothing, next to what is there, or in place of it. */
import { basename, dirname } from 'node:path';
import { getProjectInstructionsFile } from '@config/paths.js';
import {
  newInstructions, readInstructions, withSection, writeInstructions, type ProjectDescription,
} from '@services/ProjectInstructionsWriter.js';
import { formatError } from '@utils/errorUtils.js';
import { confirm } from '../pages/confirmation.js';
import { textOf } from '../pages/formState.js';
import { page, type Field, type FormPage, type Next, type PageSource, type Row, type Values } from '../pages/page.js';
import { displayPath } from '@utils/pathUtils.js';
import type { SurfaceContext } from './context.js';

type Mode = 'create' | 'add' | 'replace';
const RESULT: Record<Mode, string> = { create: 'Created', add: 'Added to', replace: 'Replaced' };

export function projectPage({ registry }: Pick<SurfaceContext, 'registry'>): PageSource {
  const file = getProjectInstructionsFile();
  const form = async (mode: Mode, existing?: string): Promise<FormPage> => {
    const detector = registry.get('project_context_detector');
    const context = detector?.getCached() ?? await detector?.detect();
    return {
      kind: 'form',
      title: mode === 'create' ? 'Describe this project' : mode === 'add' ? 'Add a section to ALLY.md' : 'Replace ALLY.md',
      layout: 'steps',
      fields: fieldsOf(context?.projectName ?? basename(dirname(file)), context?.languages[0]),
      submit: { label: 'review', run: async values => ({ to: 'page', page: reviewPage(file, mode, existing, described(values)) }) },
    };
  };
  return page('ALLY.md', async () => {
    const existing = await readInstructions(file);
    if (existing === undefined) return form('create');
    const open = (id: Mode, label: string, detail: string): Row =>
      ({ id, label, detail, open: { verb: 'start', page: page('project', () => form(id, existing)) } });
    return {
      kind: 'list',
      title: 'This project has instructions already',
      text: displayPath(file),
      rows: [
        open('add', 'Add a section…', 'What is there stays as it is.'),
        open('replace', 'Replace them…', 'You see what changes before anything is written.'),
        { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
      ],
    };
  });
}

function fieldsOf(name: string, language?: string): Field[] {
  const line = (id: string, step: string, label: string, example: string, initial?: string): Field =>
    ({ kind: 'text', id, step, label, example, initial, optional: true });
  const commands = (id: string, step: string, label: string, example: string): Field =>
    ({ kind: 'text', id, step, label, example, multiline: true, optional: true, hint: 'One command per line' });
  return [
    { kind: 'text', id: 'name', step: 'Name', label: 'Project name', example: 'my-project', initial: name },
    line('description', 'Description', 'What is it, in a sentence?', 'A terminal client for local models'),
    line('language', 'Language', 'Primary language', 'TypeScript', language),
    commands('setup', 'Setup', 'Commands to set it up', 'npm install'),
    commands('build', 'Build', 'Commands to build it', 'npm run build'),
    commands('test', 'Tests', 'Commands to test it', 'npm test'),
    line('formatter', 'Formatter', 'Formatter', 'prettier'),
    line('linter', 'Linter', 'Linter', 'eslint'),
  ];
}

function described(values: Values): ProjectDescription {
  const lines = (id: string) => textOf(values, id).split('\n').map(line => line.trim()).filter(Boolean);
  return {
    name: textOf(values, 'name'), description: textOf(values, 'description'), language: textOf(values, 'language'),
    setup: lines('setup'), build: lines('build'), test: lines('test'),
    formatter: textOf(values, 'formatter'), linter: textOf(values, 'linter'),
  };
}

function reviewPage(file: string, mode: Mode, existing: string | undefined, project: ProjectDescription): PageSource {
  const content = mode === 'add' ? withSection(existing ?? '', project) : newInstructions(project);
  const write = async (): Promise<Next> => {
    try {
      await writeInstructions(file, existing, content);
    } catch (error) {
      throw new Error(`${displayPath(file)} was not written: ${formatError(error)}`, { cause: error });
    }
    return { to: 'close', notice: `${RESULT[mode]} ALLY.md` };
  };
  if (mode === 'create') {
    return page('instructions', () => ({
      kind: 'report',
      title: 'Create ALLY.md?',
      text: 'Ally reads it at the start of every conversation in this project.',
      body: { markdown: content },
      rows: [
        { id: 'create', label: 'Create', run: { label: 'create', run: write } },
        { id: 'back', label: 'Go back and change it', run: { label: 'back', run: async () => ({ to: 'back' }) } },
      ],
    }));
  }
  return confirm({
    question: mode === 'add' ? 'Add this section to ALLY.md?' : 'Replace ALLY.md?',
    effect: mode === 'add' ? 'It goes at the end, and the rest stays as it is.' : 'Everything that is in it now is deleted.',
    verb: mode === 'add' ? 'Add' : 'Replace',
    danger: mode === 'replace',
    details: { diffs: [{ path: displayPath(file), before: existing ?? '', after: content }] },
    run: write,
  });
}
