import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { FileChecker, CheckResult, CheckIssue } from './types.js';
import { API_TIMEOUTS } from '../config/constants.js';

/** What typeScriptWorker.js reports back. */
type WorkerReport = Required<Pick<CheckResult, 'errors' | 'dependentErrors' | 'covers'>>;

// Importers are checked only while this share of the timeout lasts, so a widely
// used module still gets its own result. The worker reports how many it reached.
const DEPENDENTS_BUDGET_SHARE = 0.5;

export class TypeScriptChecker implements FileChecker {
  readonly name = 'typescript';

  constructor(private readonly useProjectConfig = true) {}

  canCheck(filePath: string): boolean {
    return /\.(?:[cm]?ts|tsx)$/.test(filePath);
  }

  // Parallel file edits must not load multiple copies of a large project.
  private static pending = Promise.resolve();

  check(filePath: string, content: string, previousContent?: string, originals?: ReadonlyMap<string, string>): Promise<CheckResult> {
    const next = TypeScriptChecker.pending.then(() => this.run(filePath, content, previousContent, originals));
    TypeScriptChecker.pending = next.then(() => {}, () => {});
    return next;
  }

  private async run(filePath: string, content: string, previousContent?: string, originals?: ReadonlyMap<string, string>): Promise<CheckResult> {
    const start = performance.now();
    const timeoutMs = this.useProjectConfig ? API_TIMEOUTS.TSC_PROJECT_CHECK_TIMEOUT : API_TIMEOUTS.TSC_STANDALONE_CHECK_TIMEOUT;
    const result = (report: Partial<WorkerReport> & { errors: CheckIssue[] }, skipped?: string): CheckResult => ({
      checker: this.name, passed: !skipped && !report.errors.length && !report.dependentErrors?.length,
      warnings: [], checkTimeMs: performance.now() - start, ...report, ...(skipped && { skipped }),
    });
    try {
      const report = await new Promise<WorkerReport>((accept, reject) => {
        const worker = new Worker(new URL('./typeScriptWorker.js', import.meta.url), {
          workerData: {
            filePath: resolve(filePath), content, previousContent, originals, useProjectConfig: this.useProjectConfig,
            dependentsBudgetMs: timeoutMs * DEPENDENTS_BUDGET_SHARE,
          },
          resourceLimits: { maxOldGenerationSizeMb: 4096 },
        });
        const timeout = setTimeout(() => {
          reject(new Error('TypeScript check timed out'));
          void worker.terminate();
        }, timeoutMs);
        let received: WorkerReport | undefined;
        worker.once('message', (message: WorkerReport) => { received = message; });
        worker.once('error', reject);
        worker.once('exit', code => {
          clearTimeout(timeout);
          if (code === 0 && received) return accept(received);
          reject(new Error('Compiler exited without diagnostics (exit ' + code + ')'));
        });
      });
      return result(report);
    } catch (error) {
      return result({ errors: [] }, (error instanceof Error ? error.message : String(error)).slice(0, 400) || 'Compiler unavailable');
    }
  }
}
