import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as paths from '@config/paths.js';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { projectPage } from '../project.js';
import { registryOf } from './context.js';

let dir: string, file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-project-'));
  file = join(dir, 'ALLY.md');
  vi.spyOn(paths, 'getProjectInstructionsFile').mockReturnValue(file);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await chmod(dir, 0o700);
  await rm(dir, { recursive: true, force: true });
});

const start = () => walk(projectPage({ registry: registryOf({
  project_context_detector: { getCached: () => ({ projectName: 'demo', languages: ['Rust'] }) },
}) }));
/** Everything after the name, which is where a form starts. */
async function fill(at: ReturnType<typeof walk>, name = 'demo') {
  await at.type(name);
  for (const answer of ['', 'Rust', '', 'cargo build', 'cargo test\ncargo clippy', '', '']) await at.type(answer);
}

it('starts from what is known, and shows the file before it creates it', async () => {
  const at = start();
  expect(await at.page()).toMatchObject({ kind: 'form', fields: expect.arrayContaining([
    expect.objectContaining({ id: 'name', initial: 'demo' }), expect.objectContaining({ id: 'language', initial: 'Rust' }),
  ]) });
  await fill(at);
  expect(await at.page()).toMatchObject({ title: 'Create ALLY.md?', body: { markdown: expect.stringContaining('cargo test\ncargo clippy') } });
  await expect(readFile(file)).rejects.toThrow();
  await at.choose('create');
  expect(await readFile(file, 'utf8')).toContain('**Name**: demo');
  expect(at.notices).toEqual(['Created ALLY.md']);
  expect(at.close).toHaveBeenCalledOnce();
});

it('needs a name', async () => {
  const at = start();
  await at.type('  ');
  expect((await at.draft())?.fields.name?.error).toBe('Enter the project name');
  expect((await at.draft())?.focus).toBe(0);
});

it('leaves instructions that are there as they are when it is canceled', async () => {
  const before = '# Rules\r\nKeep this.  ';
  await writeFile(file, before);
  const first = start();
  await first.choose('cancel');
  expect(first.close).toHaveBeenCalledOnce();
  const later = start();
  await later.choose('replace');
  await fill(later);
  expect(await later.page()).toMatchObject({ title: 'Replace ALLY.md?', body: { diffs: [{ before }] } });
  await later.choose('cancel');
  expect(await readFile(file, 'utf8')).toBe(before);
});

it('adds a section, or replaces everything', async () => {
  await writeFile(file, '# Rules\n');
  const adding = start();
  await adding.choose('add');
  await fill(adding);
  await adding.choose('confirm');
  expect(await readFile(file, 'utf8')).toMatch(/^# Rules\n\n## Project information/);
  const replacing = start();
  await replacing.choose('replace');
  await fill(replacing, 'other');
  await replacing.choose('confirm');
  expect(await readFile(file, 'utf8')).not.toContain('# Rules');
  expect(replacing.notices).toEqual(['Replaced ALLY.md']);
});

it('says so when the file could not be written, and can try again', async () => {
  const at = start();
  await fill(at);
  await chmod(dir, 0o500);
  await at.choose('create');
  expect(await at.problem()).toContain('was not written');
  expect(at.close).not.toHaveBeenCalled();
  await chmod(dir, 0o700);
  await at.choose('create');
  expect(at.close).toHaveBeenCalledOnce();
});
