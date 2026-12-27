import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ReadStateManager } from '../../services/ReadStateManager.js';
import { BashTool } from '../BashTool.js';
import { observeShellRead } from '../shellInspection.js';

const file = resolve('src/tools/BashTool.ts');
const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
const cwd = process.cwd();

describe('verified shell inspection', () => {
  it('credits only complete, admitted source ranges to their reader', async () => {
    const reads = new ReadStateManager();
    const tool = new BashTool(new ActivityStream());
    const run = (limit: number) => tool.execute({ command: `sed -n '1,2p;5p' '${file}'` }, 'inspect', undefined, false, false, {
      agentId: 'owner', registryScope: { get: (name: string) => name === 'read_state_manager' ? reads : undefined },
      outputBudget: { limitTokens: limit, maxResultTokensByCallId: new Map([['inspect', limit]]) },
    });
    expect((await run(1)).success).toBe(true);
    expect(reads.validateLinesRead(file, 1, 2, 'owner').success).toBe(false);
    expect((await run(1000))._non_truncatable).toBe(true);
    expect(reads.validateLinesRead(file, 1, 2, 'owner').success).toBe(true);
    expect(reads.validateLinesRead(file, 5, 5, 'owner').success).toBe(true);
    expect(reads.validateLinesRead(file, 3, 4, 'owner').success).toBe(false);
    expect(reads.validateLinesRead(file, 1, 2, 'other').success).toBe(false);
  });

  it('requires full fidelity and rejects compound commands and transformations', async () => {
    const reads = new ReadStateManager();
    const first = lines[0] + '\n';
    for (const command of [`cat ${file}`, `head -2 ${file}`, `cat ${file} | head -1`, `head -1 ${file}; true`, `sed -n '1s/a/b/p' ${file}`]) {
      expect(await observeShellRead(command, cwd, first, reads, 'owner')).toBe(false);
    }
    expect(await observeShellRead(`head -1 ${file}`, cwd, first, reads, 'owner')).toBe(true);
    expect(await observeShellRead(`tail -n 1 ${file}`, cwd, lines.at(-1) + '\n', reads, 'owner')).toBe(true);
    expect(reads.validateLinesRead(file, lines.length, lines.length, 'owner').success).toBe(true);
  });
});
