import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newInstructions, readInstructions, withSection, writeInstructions } from '../ProjectInstructionsWriter.js';

const bare = { name: 'ally', setup: [], build: [], test: [] };

describe('what is written', () => {
  it('has a heading only for what was entered', () => {
    const text = newInstructions({ ...bare, language: 'TypeScript', test: ['npm test', 'npm run lint'], linter: 'eslint' });
    expect(text).toMatch(/^# ALLY\.md\n/);
    expect(text).toContain('**Name**: ally\n**Primary language**: TypeScript\n');
    expect(text).toContain('### Testing\n\n```bash\nnpm test\nnpm run lint\n```');
    expect(text).toContain('**Linter**: eslint');
    for (const absent of ['Description', 'Build', 'setup', 'Formatter', 'undefined']) expect(text).not.toContain(absent);
  });

  it.each(['# Rules', '# Rules\n', '# Rules\n\n', ''])('adds a section after %j and changes nothing before it', existing => {
    const text = withSection(existing, bare);
    expect(text.startsWith(existing)).toBe(true);
    expect(text.slice(existing.trimEnd().length)).toMatch(existing ? /^\n\n## Project information/ : /^## Project information/);
  });
});

describe('writing it', () => {
  let dir: string, file: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ally-instructions-'));
    file = join(dir, 'ALLY.md');
  });
  afterEach(async () => {
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
  });

  it('creates and replaces the file', async () => {
    expect(await readInstructions(file)).toBeUndefined();
    await writeInstructions(file, undefined, 'one');
    await writeInstructions(file, 'one', 'two');
    expect(await readInstructions(file)).toBe('two');
  });

  it('leaves alone what somebody else wrote in the meantime', async () => {
    await writeFile(file, 'theirs');
    await expect(writeInstructions(file, undefined, 'mine')).rejects.toThrow('changed in the meantime');
    await expect(writeInstructions(file, 'older', 'mine')).rejects.toThrow('changed in the meantime');
    expect(await readFile(file, 'utf8')).toBe('theirs');
  });

  it('writes to the file a link points to', async () => {
    await mkdir(join(dir, 'shared'));
    const target = join(dir, 'shared', 'rules.md');
    await writeFile(target, 'old');
    await symlink(target, file);
    await writeInstructions(file, 'old', 'new');
    expect(await readFile(target, 'utf8')).toBe('new');
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
  });

  it('fails when the file cannot be written or read', async () => {
    await mkdir(file);
    await expect(readInstructions(file)).rejects.toThrow();
    await chmod(dir, 0o500);
    await expect(writeInstructions(join(dir, 'other.md'), undefined, 'x')).rejects.toThrow();
  });
});
