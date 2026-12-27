import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseLiteralReadSyntax } from '../security/LiteralReadSyntax.js';
import { resolveWorkspaceTarget } from '../security/WorkspaceActionPaths.js';
import { fileMutationCoordinator } from '../services/FileMutationCoordinator.js';
import type { ToolExecutionContext } from '../types/index.js';
import type { ReadStateManager } from '../services/ReadStateManager.js';

/** Observation only, never command authorization. Reject transformations and compare
 * the entire admitted stdout against complete lines of the current workspace file. */
export async function observeShellRead(command: string, cwd: string, stdout: string, reads: ReadStateManager,
  owner: string, scope?: ToolExecutionContext['readScope']): Promise<boolean> {
  try {
    const pipelines = parseLiteralReadSyntax(command);
    if (pipelines.length !== 1 || pipelines[0]!.stages.length !== 1) return false;
    const { words } = pipelines[0]!.stages[0]!;
    const [program, ...args] = words;
    const file = args.pop();
    if (!file || file.startsWith('-') || !program || !/^(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail|sed)$/.test(program)) return false;
    const name = path.basename(program);
    const ranges: [number, number][] = [];
    let tail = 0;
    if (name === 'sed') {
      if (args.length !== 2 || args[0] !== '-n') return false;
      for (const expression of args[1]!.split(';')) {
        const match = /^\s*([1-9]\d*)(?:,([1-9]\d*|\$))?p\s*$/.exec(expression);
        if (!match) return false;
        const start = Number(match[1]);
        const end = match[2] === '$' ? Infinity : Number(match[2] ?? start);
        if (start <= (ranges.at(-1)?.[1] ?? 0) || end < start) return false;
        ranges.push([start, end]);
      }
    } else if (name === 'cat') {
      if (args.length) return false;
      ranges.push([1, Infinity]);
    } else {
      const match = /^(?:-n ?|-)([1-9]\d*)$/.exec(args.join(' '));
      if (args.length && !match) return false;
      const count = Number(match?.[1] ?? 10);
      if (name === 'tail') tail = count;
      else ranges.push([1, count]);
    }
    const target = await resolveWorkspaceTarget(file, cwd, process.cwd());
    if (!target || target.path !== path.resolve(cwd, file) || await scope?.refusal(target.path)) return false;
    return await fileMutationCoordinator.run(target.path, async () => {
      const info = await stat(target.path);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return false;
      const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await readFile(target.path));
      if (text.includes('\0')) return false;
      const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      if (tail) ranges.push([Math.max(1, lines.length - tail + 1), lines.length]);
      if (!stdout || ranges.map(([start, end]) => lines.slice(start - 1, end).join('')).join('') !== stdout) return false;
      for (const [start, end] of ranges) {
        if (start <= lines.length) reads.trackRead(target.path, start, Math.min(lines.length, end), owner);
      }
      return true;
    });
  } catch {
    // Unsupported syntax, inaccessible files and races never change the shell result.
    return false;
  }
}
