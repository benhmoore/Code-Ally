import { redactSensitiveText } from '../utils/redaction.js';
import type { ProcessInfo } from '../services/BashProcessManager.js';

/** Task-local observations, never grants. No transcripts, file contents or process arguments. */
export interface PermissionReviewContext {
  latestDirection?: string;
  facts: {
    delegated: boolean;
    recentlyEditedPaths: string[];
    runningShells: { id: string; pid: number }[];
  };
  agentNotes: { objective?: string; assignment?: string; rationale?: string };
}

const brief = (text?: string) => text?.trim() ? redactSensitiveText(text.trim().slice(0, 400)) : undefined;

/** One invocation only, even when a pooled agent is reused. */
export class ReviewActivity {
  private readonly edits = new Set<string>();
  private readonly started = Date.now();

  constructor(private readonly assignment?: string) {}

  edited(paths: readonly string[]): void {
    for (const path of paths) {
      if (!path || path.length > 512) continue;
      this.edits.delete(path);
      this.edits.add(path);
      if (this.edits.size > 8) this.edits.delete(this.edits.values().next().value!);
    }
  }

  snapshot(input: {
    latestDirection?: string;
    delegated: boolean;
    owner?: string;
    processes: readonly ProcessInfo[];
    objective?: string;
    rationale?: string;
  }): PermissionReviewContext {
    const runningShells = input.processes.filter(p => input.owner && p.ownerId === input.owner
      && p.startTime >= this.started && p.status === 'running' && p.process.pid === p.pid
      && p.process.exitCode === null && p.process.signalCode === null)
      .slice(-6).map(({ id, pid }) => ({ id, pid }));
    return {
      latestDirection: input.latestDirection && input.latestDirection.length <= 1024 ? input.latestDirection : undefined,
      facts: { delegated: input.delegated, recentlyEditedPaths: [...this.edits], runningShells },
      agentNotes: {
        objective: brief(input.objective),
        assignment: input.delegated ? brief(this.assignment) : undefined,
        rationale: brief(input.rationale),
      },
    };
  }
}
