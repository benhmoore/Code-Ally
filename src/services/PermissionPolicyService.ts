/** Selective permission decisions for bounded edits and interactive shell operations. */
import { createPermissionReviewRequest, reviewAction } from '../security/PermissionReviewRequest.js';
import type { ModelClient } from '../llm/ModelClient.js';
import { API_TIMEOUTS } from '../config/constants.js';
import { REVIEW_SCOPE } from './SessionUsage.js';
import { ActivityStream } from './ActivityStream.js';
import { ActivityEventType, type PermissionReviewData } from '../types/index.js';
import type { Config } from '../types/index.js';
import type { PermissionMode } from '../security/PermissionMode.js';
import { classifyAutoAction, type AutoActionDecision } from '../security/AutoActionPolicy.js';
import { authorizeAutoReadCommand, type ReadCommandPlan } from '../security/ReadCommandPlan.js';
import { authorizeAutoGrepRead } from '../security/GrepReadBoundary.js';

import type { PermissionDecision } from '../security/PermissionDecision.js';
import { SEPARATOR } from '../utils/format.js';
export interface PermissionSnapshot {
  requestedMode: PermissionMode;
  effectiveMode: PermissionMode;
  fallbackReason?: string;
  reviewing: boolean;
}
export interface PermissionEvaluation {
  toolMetadata?: import('../security/ToolPermissionMetadata.js').ToolPermissionMetadata;
  toolName: string;
  args: Record<string, unknown>;
  workspaceRoot: string;
  reviewShell?: boolean;
  /** Original human instructions, never tool output or an agent's justification. */
  task?: string;
  taskIsCurrent?: () => boolean;
  reviewContext?: () => import('../security/PermissionReviewContext.js').PermissionReviewContext;
  signal?: AbortSignal;
  reviewModel?: Pick<ModelClient, 'send' | 'modelName'> & Partial<Pick<ModelClient, 'capabilities'>>;
}
// Verified reads already have a complete local plan. Describe it without
// sending file paths to the model or delaying execution for another request.
function describeRead(plan: ReadCommandPlan): string {
  const labels: Record<string, string> = {
    pwd: 'Show the working directory',
    ls: 'List directory entries',
    find: 'Find workspace entries',
    cat: 'Read',
    head: 'Show the first lines of',
    tail: 'Show the last lines of',
    wc: 'Count text in',
    sort: 'Sort output',
    uniq: 'Group adjacent lines',
    status: 'Check Git status',
    diff: 'Show Git changes',
    log: 'Show commit history',
    branch: 'Check Git branches',
    remote: 'List Git remotes',
  };
  const parts = plan.steps.flatMap(step =>
    step.stages.map(stage => {
      if (stage.effect === 'directory_change') return 'Change directory';
      if (stage.effect === 'literal_output') return 'Print text';
      const program = stage.executable?.split('/').pop();
      if (program === 'git') {
        const family = stage.argv.find(arg => ['status', 'diff', 'log', 'branch', 'remote'].includes(arg));
        return labels[family ?? ''] ?? 'Inspect the Git repository';
      }
      const label = labels[program ?? ''] ?? 'Inspect the workspace';
      if (!['cat', 'head', 'tail', 'wc'].includes(program ?? '')) return label;
      const files = stage.argv.filter(arg => arg.startsWith('/'));
      const target = files.length > 1 ? `${files.length} files` : (files[0]?.split('/').pop() ?? 'output');
      return `${label} ${target}`;
    })
  );
  return parts.join(SEPARATOR).slice(0, 240);
}

/** The arguments as they will take effect, with what the host knows about their target. */
function reviewedOperation(args: Record<string, unknown>, policy: AutoActionDecision): Record<string, unknown> {
  const { workingDirectory, ...details } = policy.review ?? {};
  return {
    ...args,
    ...(workingDirectory !== undefined && { working_dir: workingDirectory }),
    ...details,
    ...policy.observed,
  };
}

export class PermissionPolicyService {
  private readonly reviews: ActivityStream;
  private sequence = 0;

  constructor(stream = new ActivityStream()) {
    this.reviews = stream.createScoped(REVIEW_SCOPE);
  }

  private snapshot: PermissionSnapshot = {
    requestedMode: 'manual',
    effectiveMode: 'manual',
    reviewing: false,
  };
  private readonly listeners = new Set<() => void>();
  private controller = new AbortController();
  private shadow = false;
  private reviewerEffort?: string;
  private generation = 0;
  private activeReviews = 0;
  private closed = false;
  getSnapshot = (): PermissionSnapshot => this.snapshot;
  getRevision(): number {
    return this.generation;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(patch: Partial<PermissionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  configure(config: Config): void {
    if (this.closed) return;
    this.controller.abort();
    this.controller = new AbortController();
    this.generation++;
    this.activeReviews = 0;
    this.reviewerEffort = config.reviewer_effort === 'inherit' ? undefined : config.reviewer_effort;
    this.shadow = config.reviewer_shadow && config.permission_mode !== 'manual';
    this.publish({
      requestedMode: config.permission_mode,
      effectiveMode: this.shadow && config.permission_mode === 'auto' ? 'manual' : config.permission_mode,
      fallbackReason: this.shadow ? 'Shadow review keeps manual approval.' : undefined,
      reviewing: false,
    });
  }

  async evaluate(input: PermissionEvaluation): Promise<PermissionDecision> {
    const generation = this.generation;
    const finish = (
      verdict: PermissionDecision['verdict'],
      reason: string,
      source: PermissionDecision['source'] = 'policy',
      explanation?: PermissionDecision['explanation']
    ): PermissionDecision => {
      const result = {
        toolName: input.toolName,
        verdict,
        reason,
        source,
        timestamp: Date.now(),
        ...(source === 'reviewer' || source === 'shadow' ? { reviewerModel: input.reviewModel?.modelName } : {}),
        ...(explanation ? { explanation } : {}),
      };
      return result;
    };
    const stale = () => generation !== this.generation || this.closed || input.signal?.aborted;
    if (stale()) return finish('ask', 'Permission review was canceled.');
    const mode = this.snapshot.requestedMode;
    const shell = input.reviewShell === true;
    const shadow = this.shadow;
    if (mode === 'manual' || (mode === 'allow-all' && !shell)) return finish('ask', 'Manual approval is required.');
    // Capture shell arguments before asynchronous classification as well as model review.
    const shellArguments = shell ? JSON.stringify(input.args) : undefined;
    const policy = await classifyAutoAction(input);
    if (shell && JSON.stringify(input.args) !== shellArguments)
      return finish('ask', 'The command changed during review.');
    if (stale()) return finish('ask', 'Permission settings changed during review.');
    if (policy.kind !== 'review') {
      if (!shadow && policy.kind === 'allow') {
        if (policy.readCommand) authorizeAutoReadCommand(input.args, policy.readCommand);
        if (policy.grepRead) authorizeAutoGrepRead(input.args, policy.grepRead);
      }
      return finish(
        shadow && policy.kind === 'allow' ? 'ask' : policy.kind,
        policy.reason,
        shadow ? 'shadow' : 'policy',
        policy.readCommand ? { text: describeRead(policy.readCommand), mayMakeChanges: false } : undefined
      );
    }
    if (!input.task?.trim()) return finish('ask', 'The full authorization context is unavailable.');
    if (!input.reviewModel) return finish('ask', 'The primary model is unavailable.');
    const reviewedArguments = shellArguments ?? JSON.stringify(input.args);
    const context = input.reviewContext?.();
    const messages = createPermissionReviewRequest(
      input.task,
      input.toolName,
      shell ? reviewedOperation(input.args, policy) : input.args,
      input.reviewModel.capabilities, context
    );
    if (!messages)
      return finish('ask', 'The action and task exceed the 64 KiB automatic review limit.', 'policy', 'unavailable');
    const deadline = AbortSignal.timeout(API_TIMEOUTS.PERMISSION_REVIEW_TIMEOUT);
    const signal = AbortSignal.any([
      this.controller.signal,
      deadline,
      ...(input.signal ? [input.signal] : []),
    ]);
    const started = Date.now();
    const model = input.reviewModel.modelName;
    let outcome: PermissionReviewData['outcome'] = 'failed';
    this.activeReviews++;
    this.publish({ reviewing: true });
    try {
      const answer = await reviewAction(input.reviewModel, messages, signal, this.reviews, this.reviewerEffort);
      if (stale()) return finish('ask', 'Automatic review was canceled.', 'policy', 'unavailable');
      if (deadline.aborted)
        return finish('ask', 'Automatic review timed out after ' + API_TIMEOUTS.PERMISSION_REVIEW_TIMEOUT / 1000 + ' seconds.', 'policy', 'unavailable');
      if ('failure' in answer) return finish('ask', answer.failure, 'policy', 'unavailable');
      if (answer.decision === 'allow') {
        const currentPolicy = await classifyAutoAction(input);
        if (input.taskIsCurrent && !input.taskIsCurrent())
          return finish('ask', 'The task changed during review. Check the action against the latest request.', 'policy', 'unavailable');
        if (context?.facts.runningShells.length) {
          const live = input.reviewContext?.().facts.runningShells;
          if (context.facts.runningShells.some(shell => !live?.some(p => p.id === shell.id && p.pid === shell.pid)))
            return finish('ask', 'A shell used as review context is no longer running.', 'policy', 'unavailable');
        }
        if (
          stale() ||
          signal.aborted ||
          JSON.stringify(input.args) !== reviewedArguments ||
          currentPolicy.kind !== 'review' ||
          JSON.stringify(currentPolicy.review) !== JSON.stringify(policy.review)
        )
          return finish('ask', 'The reviewed action or target changed before approval.', 'policy', 'unavailable');
      }
      outcome = shadow ? (answer.decision === 'allow' ? 'shadowAllow' : 'shadowAsk')
        : answer.decision === 'allow' ? 'allowed' : 'asked';
      const reason = answer.decision === 'allow' ? 'The primary model approved this action.' : answer.reason;
      return finish(
        shadow ? 'ask' : answer.decision,
        shadow ? (answer.decision === 'allow' ? 'Shadow review recommends allowing this operation.' : 'Shadow review requests confirmation. ' + reason) : reason,
        shadow ? 'shadow' : 'reviewer',
        shell ? { text: answer.summary, mayMakeChanges: answer.effect === 'may_change_state' } : undefined
      );
    } finally {
      const timestamp = Date.now();
      this.reviews.emit({
        type: ActivityEventType.PERMISSION_REVIEW, id: 'review-' + ++this.sequence, timestamp,
        data: { model, outcome: stale() ? 'canceled' : outcome, durationMs: Math.max(0, timestamp - started) },
      });
      if (generation === this.generation) {
        this.activeReviews--;
        this.publish({ reviewing: this.activeReviews > 0 });
      }
    }
  }

  async cleanup(): Promise<void> {
    this.closed = true;
    this.generation++;
    this.controller.abort();
    this.listeners.clear();
    this.activeReviews = 0;
    this.publish({ reviewing: false });
  }
}
