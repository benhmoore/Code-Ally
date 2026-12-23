/** Commands about the folder Ally works in, with real files. */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdditionalDirectoriesManager } from '@services/AdditionalDirectoriesManager.js';
import { FocusManager } from '@services/FocusManager.js';
import { commandSession } from './helpers/commandSession.js';
import { resultText } from './helpers/resultText.js';

const original = process.cwd();
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ally-project-commands-')));
  await mkdir(join(root, 'project', 'my src'), { recursive: true });
  await mkdir(join(root, 'my other'));
  process.chdir(join(root, 'project'));
});
afterEach(async () => {
  process.chdir(original);
  await rm(root, { recursive: true, force: true });
});

it('reads and removes ALLY.md', async () => {
  const { run, confirm } = commandSession();
  expect(resultText(await run('/project view'))).toContain('This project has no ALLY.md');
  expect(await run('/project remove')).toEqual({ kind: 'error', message: 'This project has no ALLY.md' });
  await writeFile('ALLY.md', '# ALLY.md\n\nhello project\n');
  expect(resultText(await run('/project view'))).toContain('hello project');
  expect(await confirm('/project remove')).toMatchObject({ kind: 'notice' });
  expect(existsSync('ALLY.md')).toBe(false);
});

it('focuses on a folder with a space in its name, quoted or not, and takes the focus back', async () => {
  const focus = new FocusManager();
  const { run } = commandSession({ focus_manager: focus });
  expect(resultText(await run('/focus'))).toContain('No focus is set');
  for (const path of ['my src', '"my src"']) {
    expect(await run(`/focus ${path}`)).toMatchObject({ kind: 'notice' });
    expect(focus.getFocusDisplay()).toContain('my src');
  }
  expect(await run('/focus nosuch')).toMatchObject({ kind: 'error' });
  expect(await run('/focus clear')).toMatchObject({ kind: 'notice' });
  expect(focus.isFocused()).toBe(false);
});

it('adds, lists and removes a directory, and tells Ally about both', async () => {
  const addMessage = vi.fn();
  const { run } = commandSession({ additional_dirs_manager: new AdditionalDirectoriesManager() }, { addMessage });
  expect(resultText(await run('/dirs'))).toContain('No additional directories');
  expect(await run('/dirs add ../nosuch')).toMatchObject({ kind: 'error' });
  expect(addMessage).not.toHaveBeenCalled();
  expect(await run('/dirs add ../my other')).toMatchObject({ kind: 'notice' });
  expect(resultText(await run('/dirs'))).toContain('my other');
  expect(await run('/dirs remove "../my other"')).toMatchObject({ kind: 'notice' });
  expect(resultText(await run('/dirs'))).toContain('No additional directories');
  expect(addMessage).toHaveBeenCalledTimes(2);
});
