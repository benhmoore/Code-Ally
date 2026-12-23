import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveMemory } from '../projectMemory.js';

describe('saveMemory', () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'memory-')); });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('starts ALLY.md in a project without instructions', () => {
    expect(saveMemory('always run tests', directory)).toBe('ALLY.md');
    expect(readFileSync(join(directory, 'ALLY.md'), 'utf-8')).toBe('- always run tests\n');
  });

  it('adds to the instructions there are', () => {
    writeFileSync(join(directory, 'ALLY.md'), '# Project\n\n- first rule\n\n');
    saveMemory('second rule', directory);
    expect(readFileSync(join(directory, 'ALLY.md'), 'utf-8')).toBe('# Project\n\n- first rule\n- second rule\n');
  });

  it('says why it could not write', () => {
    const file = join(directory, 'ALLY.md');
    writeFileSync(file, '- kept\n');
    chmodSync(file, 0o444);
    expect(() => saveMemory('unwritable', directory)).toThrow(/EACCES/);
    expect(readFileSync(file, 'utf-8')).toBe('- kept\n');
  });
});
