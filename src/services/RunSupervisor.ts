import { redactSensitiveText } from '../utils/redaction.js';
import { ServiceRegistry } from './ServiceRegistry.js';

/** What the agent says it completed. Nothing checks that it is true. */
export interface CompletionClaim {
  summary: string;
  evidence?: string[];
  remainingRisks?: string[];
}
export type RunOutcome =
  | ({ kind: 'completed' } & CompletionClaim)
  | { kind: 'retryable_failure'; error: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'cancelled'; reason: string }
  | { kind: 'failed'; error: string };

/** Work that goes on until it has an outcome, however many replies that takes. */
export interface Run {
  readonly objective: string;
  outcome?: RunOutcome;
}

/** Keeps the run of this process and decides when it may end. */
export class RunSupervisor {
  private latest?: Run;

  /** The run that has no outcome yet. */
  get active(): Run | undefined { return this.latest?.outcome ? undefined : this.latest; }

  /** How the latest run ended. */
  get outcome(): RunOutcome | undefined { return this.latest?.outcome; }

  start(objective: string): Run {
    return this.latest = { objective };
  }

  /** Returns what still stands in the way. The run is complete when that is nothing. */
  complete(claim: CompletionClaim): string[] {
    if (!this.active) return ['No run is active'];
    const registry = ServiceRegistry.getInstance();
    const blockers: string[] = [];
    const todos = registry.get('todo_manager')?.getTodos().filter(({ status }) => status !== 'completed') ?? [];
    if (todos.length) blockers.push(`${todos.length} todo item(s) remain incomplete`);
    const required = registry.get('background_task_registry')?.list().filter(({ blocksCompletion }) => blocksCompletion) ?? [];
    const running = required.filter(({ status }) => status === 'running');
    if (running.length) blockers.push(`${running.length} required background task(s) are still running`);
    const undelivered = required.filter(({ resultPending }) => resultPending);
    if (undelivered.length) blockers.push(`${undelivered.length} required background result(s) await delivery`);
    if (!blockers.length) this.finish({ kind: 'completed', ...claim });
    return blockers;
  }

  // What a server or a command said can hold a key, and the outcome is printed for a script.
  block(reason: string): void { this.finish({ kind: 'blocked', reason: redactSensitiveText(reason) }); }
  cancel(reason: string): void { this.finish({ kind: 'cancelled', reason: redactSensitiveText(reason) }); }
  fail(error: string): void { this.finish({ kind: 'failed', error: redactSensitiveText(error) }); }

  /** The first outcome stands. */
  private finish(outcome: RunOutcome): void {
    const run = this.active;
    if (run) run.outcome = outcome;
  }
}
