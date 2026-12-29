import { fork, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileChecker, CheckResult, CheckIssue } from './types.js';
import { API_TIMEOUTS } from '../config/constants.js';

/** What typeScriptWorker.js reports back when it could check the file. */
type WorkerReport = Required<Pick<CheckResult, 'errors' | 'dependentErrors' | 'covers'>>;

const WORKER_PATH = fileURLToPath(new URL('./typeScriptWorker.js', import.meta.url));

// The files of one patch are checked one after another. Keeping the compiler
// that long saves parsing the same project again for each of them.
const IDLE_MS = 10_000;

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
      return result(await runWorker({
        filePath: resolve(filePath), content, previousContent, originals, useProjectConfig: this.useProjectConfig,
        dependentsBudgetMs: timeoutMs * DEPENDENTS_BUDGET_SHARE,
      }, timeoutMs));
    } catch (error) {
      return result({ errors: [] }, (error instanceof Error ? error.message : String(error)).slice(0, 400) || 'Compiler unavailable');
    }
  }
}

/** A partial report has the file's own errors. Its importers are still being checked. */
type WorkerMessage = { report: WorkerReport; partial?: true } | { failure: string };

let idle: { worker: ChildProcess; timer: NodeJS.Timeout } | undefined;

/**
 * A process rather than a thread: checking a large project is heavy enough to
 * run out of memory or crash V8, and either in a thread would end Ally too.
 */
function startWorker(): ChildProcess {
  const worker = fork(WORKER_PATH, [], {
    execArgv: ['--max-old-space-size=4096'],
    serialization: 'advanced', // The original sources are a Map.
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], // A crash report must not draw over the interface.
  });
  const kill = () => { worker.kill('SIGKILL'); };
  process.once('exit', kill);
  worker.once('close', () => {
    process.off('exit', kill);
    if (idle?.worker === worker) takeIdleWorker();
  });
  worker.on('error', () => {}); // Each request reports its own failure.
  return worker;
}

function takeIdleWorker(): ChildProcess | undefined {
  const worker = idle?.worker;
  clearTimeout(idle?.timer);
  idle = undefined;
  worker?.ref();
  worker?.channel?.ref();
  return worker;
}

function keepIdle(worker: ChildProcess): void {
  // Neither the compiler nor its timer may keep Ally from exiting.
  worker.unref();
  worker.channel?.unref();
  idle = { worker, timer: setTimeout(() => { takeIdleWorker()?.kill('SIGKILL'); }, IDLE_MS).unref() };
}

function runWorker(request: object, timeoutMs: number): Promise<WorkerReport> {
  return new Promise((accept, reject) => {
    const reused = takeIdleWorker();
    const worker = reused?.connected ? reused : startWorker();
    let own: WorkerReport | undefined;
    const finish = () => {
      clearTimeout(timeout);
      worker.off('message', receive).off('error', fail).off('close', stopped);
    };
    const fail = (error: Error) => {
      finish();
      worker.kill('SIGKILL');
      if (own) accept({ ...own, covers: 'types in this file; checking the files importing it did not finish' });
      else reject(error);
    };
    const receive = (message: unknown) => {
      const answer = message as WorkerMessage;
      if ('report' in answer && answer.partial) { own = answer.report; return; }
      finish();
      keepIdle(worker);
      if ('report' in answer) accept(answer.report);
      else reject(new Error(answer.failure));
    };
    // Unlike exit, close comes after any message still in the channel.
    const stopped = (code: number | null, signal: string | null) =>
      fail(new Error('The TypeScript compiler stopped before reporting (' + (signal ?? 'exit ' + code) + ')'));
    const timeout = setTimeout(() => fail(new Error('TypeScript check timed out')), timeoutMs);
    worker.on('message', receive).once('error', fail).once('close', stopped);
    worker.send(request, error => { if (error) worker.kill('SIGKILL'); });
  });
}
