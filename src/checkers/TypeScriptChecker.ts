import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { FileChecker, CheckResult, CheckIssue } from './types.js';
import { API_TIMEOUTS } from '../config/constants.js';

export class TypeScriptChecker implements FileChecker {
  readonly name = 'typescript';

  constructor(private readonly useProjectConfig = true) {}

  canCheck(filePath: string): boolean {
    return /\.(?:[cm]?ts|tsx)$/.test(filePath);
  }

  // Parallel file edits must not load multiple copies of a large project.
  private static pending = Promise.resolve();

  check(filePath: string, content: string): Promise<CheckResult> {
    const next = TypeScriptChecker.pending.then(() => this.run(filePath, content));
    TypeScriptChecker.pending = next.then(() => {}, () => {});
    return next;
  }

  private async run(filePath: string, content: string): Promise<CheckResult> {
    const start = performance.now();
    const result = (errors: CheckIssue[], skipped?: string): CheckResult => ({
      checker: this.name, passed: !skipped && !errors.length, errors, warnings: [],
      checkTimeMs: performance.now() - start, ...(skipped && { skipped }),
    });
    try {
      const errors = await new Promise<CheckIssue[]>((accept, reject) => {
        const worker = new Worker(new URL('./typeScriptWorker.js', import.meta.url), {
          workerData: { filePath: resolve(filePath), content, useProjectConfig: this.useProjectConfig },
          resourceLimits: { maxOldGenerationSizeMb: 4096 },
        });
        const timeout = setTimeout(() => {
          reject(new Error('TypeScript check timed out'));
          void worker.terminate();
        }, this.useProjectConfig ? API_TIMEOUTS.TSC_PROJECT_CHECK_TIMEOUT : API_TIMEOUTS.TSC_STANDALONE_CHECK_TIMEOUT);
        let diagnostics: CheckIssue[] | undefined;
        worker.once('message', (issues: CheckIssue[]) => { diagnostics = issues; });
        worker.once('error', reject);
        worker.once('exit', code => {
          clearTimeout(timeout);
          if (code === 0 && diagnostics) return accept(diagnostics);
          reject(new Error('Compiler exited without diagnostics (exit ' + code + ')'));
        });
      });
      return result(errors);
    } catch (error) {
      return result([], (error instanceof Error ? error.message : String(error)).slice(0, 400) || 'Compiler unavailable');
    }
  }
}
