import path from 'node:path';
/** One consent boundary: explicit run policy, exact session grants, selective review, then human approval. */

import { ActivityStream } from '../services/ActivityStream.js';
import { ActivityEventType, ActivityEvent, type PermissionPhase } from '../types/index.js';
import { API_TIMEOUTS, PERMISSION_MESSAGES } from '../config/constants.js';
import { PermissionDeniedError, PermissionInterruptedError, PermissionPendingError, PolicyDeniedError } from '../security/PathSecurity.js';
import { logger } from '../services/Logger.js';
import type { ScheduledTaskPermissionPolicy } from '../services/ScheduledTaskManager.js';
import type { RunPolicyManager } from '../services/RunPolicyManager.js';
import { evaluateRunAuthorization, type RunAuthorizationPolicy } from '../security/RunAuthorizationPolicy.js';

import type { PermissionMode } from '../security/PermissionMode.js';
import type { PermissionPolicyService, PermissionEvaluation } from '../services/PermissionPolicyService.js';
import type { PermissionDecision } from '../security/PermissionDecision.js';
import { editTargets } from '../utils/editTargets.js';
import { isProtectedWorkspaceWriteTarget, resolveWorkspaceTarget } from '../security/WorkspaceActionPaths.js';

export interface PermissionContext {
  /** Agent-owned continuation. A live waiter retains the exact original call. */
  onPrompt?: (requestId: string, recheckPolicy: () => void, reason?: string) => void;
  toolMetadata?: import('../security/ToolPermissionMetadata.js').ToolPermissionMetadata;
  /** Agent making the call, for effects limited to its own work and for an answer in words. */
  agentId?: string;
  /** That agent works for Ally, and is not Ally itself. */
  delegated?: boolean;
  onDecision?: (decision: PermissionDecision) => void;
  requiresConfirmation: boolean;
  workspaceRoot: string;
  task?: string;
  signal?: AbortSignal;
  reviewModel?: PermissionEvaluation['reviewModel'];
}

/**
 * Trust scope levels for permission management
 */
export enum TrustScope {
  /** Trust for this single operation only */
  ONCE = 'once',
  /** Trust for current session only */
  SESSION = 'session',
  /** Trust for specific file/directory */
  PATH = 'path',
  /** Trust globally (represented by '*' internally) */
  GLOBAL = 'global',
}

/**
 * Command sensitivity classification
 */
export enum SensitivityTier {
  /** Normal operations */
  NORMAL = 'NORMAL',
  /** Destructive single-file operations */
  SENSITIVE = 'SENSITIVE',
  /** Multi-file or system-level destructive operations */
  EXTREMELY_SENSITIVE = 'EXTREMELY_SENSITIVE',
}

/**
 * Permission path type (for context-specific trust)
 */
export type CommandPath = string | { command?: string; path?: string; files?: string[]; outside_cwd?: boolean } | null;

/**
 * What the user may answer to a permission request. The values are protocol
 * identifiers; each front end words them itself.
 */
export enum PermissionChoice {
  ALLOW = 'allow',
  DENY = 'deny',
  /** This exact file or command, for the session. */
  ALWAYS_ALLOW = 'allow_target',
  /** The same tool, for ordinary operations, until the current task ends. */
  ALLOW_TASK = 'allow_task',
  /** Deny, and say what to do instead. */
  INSTRUCT = 'instruct',
}

interface PendingPermission {
  requestId: string;
  toolName: string;
  /** Whether a task-wide approval of this tool also answers this prompt. */
  coveredByTask: () => boolean | Promise<boolean>;
  signature: string;
  createdAt: number;
  /** Why the prompt was raised, as shown to the user. */
  reason?: string;
  /** Set while a tool call is awaiting this prompt; absent once parked. */
  waiter?: { resolve: (choice: PermissionChoice) => void; reject: (error: Error) => void };
  timeoutId?: NodeJS.Timeout;
  /** The user answered while the prompt was parked; applied if the call returns. */
  answered?: PermissionChoice;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Identity of a tool call for matching a re-issued call to its parked prompt. */
export function permissionSignature(toolName: string, args: unknown): string {
  return `${toolName}\0${stableStringify(args)}`;
}

/** Recognizable system-wide effects still get a human decision. The prompt can allow them. */
function requiresExplicitShellApproval(command: string): boolean {
  return /(?:^|[;&|\n(])\s*(?:(?:\/usr)?\/(?:s?bin)\/)?(?:sudo|doas|su|mkfs(?:\.[\w-]+)?|shutdown|reboot|poweroff|halt|fdisk|parted)\b/i.test(command)
    || /\brm\s+[^\n;&|]*\s(?:\/\*?|~\/?|\.\/?)(?=$|\s|[;&|])/i.test(command)
    || /\b(?:curl|wget)\s+[^\n;&|]*\|\s*(?:bash|sh|zsh)\b/i.test(command)
    || /(?:>|\bof=)\s*\/dev\/(?:sd[a-z]|disk\d+|nvme\d)/i.test(command);
}

/**
 * TrustManager class
 *
 * Core responsibilities:
 * 1. Track trusted tools per session
 * 2. Prompt users for permissions when needed
 * 3. Analyze command sensitivity
 * 4. Apply explicit permission modes
 */
export class TrustManager {
  /**
   * Requested mode when no runtime policy service is installed
   */
  private permissionMode: PermissionMode;
  private readonly subscriptions: Array<() => void> = [];
  private permissionPolicy?: PermissionPolicyService;

  /**
   * Session-based trust storage
   * Map of tool name -> set of trusted paths/scopes
   */
  private trustedTools: Map<string, Set<string>>;

  /** Tools the user approved for the rest of the current task. */
  private readonly taskTools = new Set<string>();

  /** What the command that began the current task may do without asking. */
  private taskPolicy?: RunAuthorizationPolicy;

  /**
   * Activity stream for event-based permission prompts
   */
  private activityStream?: ActivityStream;

  /** Central interaction policy. When absent, behavior remains interactive. */
  private runPolicyManager?: RunPolicyManager;

  /**
   * Optional authorization policy for this run, consulted before trust and
   * prompting. A denied match always throws; an allowed match always passes.
   */
  private authorizationPolicy?: RunAuthorizationPolicy;

  /**
   * Strict policies deny anything they do not name, which is what an
   * unattended scheduled run needs. Non-strict policies let an unnamed tool
   * fall through to the ordinary trust and interaction checks.
   */
  private authorizationStrict = false;

  /**
   * Permission prompts the user has not answered yet.
   *
   * A prompt outlives the tool call that raised it. After the soft timeout the
   * call settles with PermissionPendingError and the entry stays here, parked
   * (no waiter), still visible to the user. Re-issuing the same call re-attaches
   * to it; anything else releases it via releaseParkedPrompts().
   */
  private pendingPermissions: Map<string, PendingPermission> = new Map();

  constructor(permissionMode: PermissionMode = 'manual', activityStream?: ActivityStream) {
    this.permissionMode = permissionMode;
    this.trustedTools = new Map();
    this.activityStream = activityStream;

    // Listen for permission responses if ActivityStream is provided
    if (this.activityStream) {
      this.subscriptions.push(
        this.activityStream.subscribe(ActivityEventType.PERMISSION_RESPONSE, event => {
          this.handlePermissionResponse(event);
        })
      );
      // Reject any pending permission prompts when the user interrupts the
      // agent, so the awaiting tool unwinds immediately instead of hanging
      // until the soft timeout.
      this.subscriptions.push(
        this.activityStream.subscribe(ActivityEventType.USER_INTERRUPT_INITIATED, () => {
          this.cancelAllPending();
        })
      );
    }
  }

  /**
   * Check if user permission is required and request if needed
   *
   * @param toolName - Name of the tool requesting permission
   * @param args - Tool arguments (for context)
   * @param path - Context-specific path/command
   * @returns True if permission granted, throws PermissionDeniedError if denied
   */
  async checkPermission(
    toolName: string,
    args: Record<string, unknown>,
    path?: CommandPath,
    context?: PermissionContext
  ): Promise<boolean> {
    if (context?.signal?.aborted) throw new PermissionInterruptedError();
    if (this.authorizationPolicy && this.checkPolicy(toolName, args, path)) return true;
    if (this.isTrusted(toolName, path)) return true;
    const workspaceRoot = context?.workspaceRoot ?? process.cwd();
    if (this.taskTools.has(toolName) && await this.isCoveredByTask(toolName, args, path, workspaceRoot)) return true;
    if (this.taskPolicy && await this.isAllowedByCommand(this.taskPolicy, toolName, args, path, workspaceRoot)) return true;
    if (context?.signal?.aborted) throw new PermissionInterruptedError();
    const mode = this.currentPermissionMode();
    const interactiveShell = toolName === 'bash' && Boolean(context && this.permissionPolicy && this.activityStream)
      && (this.runPolicyManager?.isPermissionPromptAvailable() ?? true);
    if (mode === 'allow-all' && !interactiveShell) {
      // Allow-all covers ordinary work. A catastrophic-tier operation is still
      // put to the user (without an "always allow" option) rather than refused.
      if (this.getCommandSensitivity(toolName, path) !== SensitivityTier.EXTREMELY_SENSITIVE) return true;
      return this.promptForPermission(
        toolName,
        args,
        path,
        'Allow-all mode still asks before extremely sensitive operations.',
        context?.signal, undefined, context?.onPrompt, workspaceRoot, context
      );
    }
    if (!context?.onPrompt && interactiveShell && mode !== 'manual') {
      const parked = this.findParked(permissionSignature(toolName, args));
      if (parked) return this.promptForPermission(toolName, args, path, parked.reason, context?.signal, undefined, undefined, workspaceRoot, context);
    }
    let reason = mode === 'manual' && toolName === 'bash' ? 'Manual mode requires approval for shell commands.' : undefined;
    let explanation: PermissionDecision['explanation'];
    if ((mode === 'auto' || (mode === 'allow-all' && interactiveShell)) && this.permissionPolicy) {
      const startedInManual = this.permissionPolicy.getSnapshot().effectiveMode === 'manual';
      const policyRevision = this.permissionPolicy.getRevision?.();
      const runEpoch = this.runPolicyManager?.getEpoch?.();
      const shellCommand = typeof args.command === 'string' ? args.command : undefined;
      const reviewShell = interactiveShell && Boolean(shellCommand && !requiresExplicitShellApproval(shellCommand));
      const input: PermissionEvaluation = {
        toolMetadata: context?.toolMetadata,
        toolName,
        args,
        workspaceRoot: context?.workspaceRoot ?? process.cwd(),
        task: context?.task,
        signal: context?.signal,
        reviewShell,
        reviewModel: context?.reviewModel,
      };
      const result = await this.permissionPolicy.evaluate(input);
      if (context?.signal?.aborted) throw new PermissionInterruptedError('Permission review interrupted');
      if (this.authorizationPolicy && this.checkPolicy(toolName, args, path)) return true;
      // Audit observers cannot alter the authorization result being enforced.
      context?.onDecision?.(Object.freeze({
        ...result,
        ...(typeof result.explanation === 'object' ? { explanation: Object.freeze({ ...result.explanation }) } : {}),
      }));
      if (context?.signal?.aborted) throw new PermissionInterruptedError('Permission review interrupted');
      if (result.verdict === 'allow') {
        if (this.currentPermissionMode() !== mode || this.permissionPolicy.getRevision?.() !== policyRevision
          || this.runPolicyManager?.getEpoch?.() !== runEpoch)
          throw new PermissionDeniedError('Permission settings changed during review.');
        return true;
      }
      if (result.verdict === 'deny')
        throw new PolicyDeniedError(result.reason, 'auto.denied', [
          'Choose an action consistent with the task or request explicit approval in Manual mode',
        ]);
      reason = result.reason;
      if (interactiveShell && !reviewShell) reason = 'Privileged or high-impact shell operations require explicit approval.';
      explanation = result.explanation;
      // Manual fallback preserves ordinary read-only behavior, but a live Auto
      // policy's explicit ask must not be bypassed by tool capability metadata.
      if (!interactiveShell && startedInManual && context?.requiresConfirmation === false) return true;
    } else if (context?.requiresConfirmation === false) return true;
    return this.promptForPermission(toolName, args, path, reason, context?.signal, explanation, context?.onPrompt, workspaceRoot, context);
  }

  /**
   * Whether a task-wide approval may stand in for this operation's own prompt.
   * It covers ordinary work in the workspace. Sensitive commands and protected
   * files always keep their own decision, whatever was approved earlier.
   */
  private isTaskGrantable(toolName: string, args: Record<string, unknown>, path: CommandPath | undefined): boolean {
    if (typeof path === 'object' && path?.command) {
      return this.getCommandSensitivity(toolName, path) === SensitivityTier.NORMAL
        && !requiresExplicitShellApproval(path.command);
    }
    const targets = editTargets(toolName, args);
    return targets.length > 0
      && !targets.some(target => isProtectedWorkspaceWriteTarget({ path: target, relativePath: target }));
  }

  /** Applying a grant also resolves links, so a file outside the workspace cannot pass as one inside it. */
  private async isCoveredByTask(
    toolName: string, args: Record<string, unknown>, path: CommandPath | undefined, workspaceRoot: string
  ): Promise<boolean> {
    if (!this.isTaskGrantable(toolName, args, path)) return false;
    for (const target of editTargets(toolName, args)) {
      const resolved = await resolveWorkspaceTarget(target, workspaceRoot, workspaceRoot);
      if (!resolved || isProtectedWorkspaceWriteTarget(resolved)) return false;
    }
    return true;
  }

  /** The user agreed to it by typing the command. What a task-wide approval leaves out still asks. */
  private async isAllowedByCommand(
    policy: RunAuthorizationPolicy, toolName: string, args: Record<string, unknown>, path: CommandPath | undefined, workspaceRoot: string
  ): Promise<boolean> {
    const command = typeof path === 'object' && path?.command ? path.command : '';
    const { verdict, reason } = evaluateRunAuthorization(policy, toolName, command);
    if (verdict !== 'allow') return false;
    // The rule is about the first of several commands only.
    if (reason === 'policy.allowed_bash_commands' && /[;&|<>`\n]|\$\(/.test(command)) return false;
    return command || editTargets(toolName, args).length
      ? this.isCoveredByTask(toolName, args, path, workspaceRoot)
      : this.getCommandSensitivity(toolName, path) === SensitivityTier.NORMAL;
  }

  /** Let the task that begins now use some tools without asking. */
  allowForTask(policy: RunAuthorizationPolicy): void {
    this.taskPolicy = policy;
  }

  private async grantForTask(toolName: string): Promise<void> {
    this.taskTools.add(toolName);
    for (const entry of [...this.pendingPermissions.values()]) {
      if (entry.toolName !== toolName || entry.answered !== undefined || !await entry.coveredByTask()) continue;
      // The prompt may have been answered or withdrawn, or the task ended, during the check.
      if (this.pendingPermissions.get(entry.requestId) !== entry || !this.taskTools.has(toolName)) continue;
      this.signalPrompt(ActivityEventType.PERMISSION_DISMISSED, entry.requestId, {});
      if (!entry.waiter) {
        entry.answered = PermissionChoice.ALLOW;
        continue;
      }
      this.pendingPermissions.delete(entry.requestId);
      entry.waiter.resolve(PermissionChoice.ALLOW);
    }
  }

  /** The task the user approved tools for is over; the next one asks again. */
  endTask(): void {
    this.taskTools.clear();
    this.taskPolicy = undefined;
  }

  private currentPermissionMode(): PermissionMode {
    return this.permissionPolicy?.getSnapshot().requestedMode ?? this.permissionMode;
  }

  setPermissionPolicy(service: PermissionPolicyService): void {
    this.permissionPolicy = service;
  }
  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  /**
   * Install the authorization policy for this run.
   *
   * @param policy - Policy to install, or undefined to clear.
   * @param options.strict - Deny anything the policy does not name.
   */
  setRunAuthorizationPolicy(policy?: RunAuthorizationPolicy, options?: { strict?: boolean }): void {
    this.authorizationPolicy = policy;
    this.authorizationStrict = options?.strict ?? false;
  }

  /** Install a scheduled task preset, which is always deny-by-default. */
  setScheduledPermissionPolicy(policy?: ScheduledTaskPermissionPolicy): void {
    this.setRunAuthorizationPolicy(policy, { strict: true });
  }

  /** Tool name globs this run can never call, for schema-level exclusion. */
  getDisallowedToolPatterns(): readonly string[] {
    return this.authorizationPolicy?.disallowed_tools ?? [];
  }

  setRunPolicyManager(manager: RunPolicyManager): void {
    this.runPolicyManager = manager;
  }

  /**
   * Apply the installed policy. Returns true when the policy grants the call,
   * false when it defers to the tiers below, and throws when it denies.
   */
  private checkPolicy(toolName: string, args: any, path?: CommandPath): boolean {
    const policy = this.authorizationPolicy;
    if (!policy) return false;

    const command =
      typeof path === 'object' && path?.command ? path.command : typeof args?.command === 'string' ? args.command : '';
    const decision = evaluateRunAuthorization(policy, toolName, command);
    if (decision.verdict === 'allow') {
      return true;
    }
    if (decision.verdict === 'defer' && !this.authorizationStrict) {
      return false;
    }

    const subject = 'Run policy';
    switch (decision.reason) {
      case 'policy.disallowed_tools':
        throw new PolicyDeniedError(`${subject} denied tool: ${toolName}`, decision.reason, [
          'Use a tool that the run policy does not deny',
        ]);
      case 'policy.denied_bash_patterns':
        throw new PolicyDeniedError(`${subject} denied shell command: ${command}`, decision.reason, [
          'Use a non-shell tool',
          'Choose a command the run policy allows',
        ]);
      case 'policy.allowed_bash_commands':
        throw new PolicyDeniedError(`${subject} is not allowed to run shell command: ${command}`, decision.reason, [
          'Use a non-shell tool',
          'Choose a command allowed by the run policy',
        ]);
      case 'policy.allowed_tools':
        throw new PolicyDeniedError(`${subject} is not allowed to use ${toolName}`, decision.reason, [
          'Use an allowed read-only tool',
          'Choose a policy-compliant alternative',
        ]);
    }
  }

  /**
   * Prompt user for permission with keyboard navigation menu
   *
   * @param toolName - Name of the tool requesting permission
   * @param args - Tool arguments for display
   * @param path - Context-specific path/command
   * @returns True if allowed, throws PermissionDeniedError if denied
   */
  private async promptForPermission(
    toolName: string,
    args: any,
    path?: CommandPath,
    decisionReason?: string,
    signal?: AbortSignal,
    explanation?: PermissionDecision['explanation'],
    onPrompt?: PermissionContext['onPrompt'],
    workspaceRoot = process.cwd(),
    asking?: Pick<PermissionContext, 'agentId' | 'delegated'>
  ): Promise<boolean> {
    // Detect command sensitivity tier
    const tier = this.getCommandSensitivity(toolName, path);

    if (this.runPolicyManager && !this.runPolicyManager.isPermissionPromptAvailable()) {
      throw new PolicyDeniedError(`Automatic run cannot request permission for ${toolName}`, 'interaction.none', [
        'Use a tool that does not require confirmation',
        'Choose a policy-allowed operation',
      ]);
    }

    // Require ActivityStream only after noninteractive policy decisions have
    // been resolved; headless runs must receive a structured denial, not a
    // missing-UI implementation error.
    if (!this.activityStream) {
      throw new Error('ActivityStream is required for permission prompts');
    }

    // Dangerous operations are approved one at a time.
    const grantable = tier !== SensitivityTier.EXTREMELY_SENSITIVE;
    const options = [
      PermissionChoice.ALLOW,
      ...(grantable ? [PermissionChoice.ALWAYS_ALLOW] : []),
      ...(grantable && this.isTaskGrantable(toolName, args, path) ? [PermissionChoice.ALLOW_TASK] : []),
      PermissionChoice.DENY,
      PermissionChoice.INSTRUCT,
    ];

    // Get user choice with event-based UI
    const choice = await this.showPermissionMenu(toolName, args, path, options, decisionReason, signal, explanation, onPrompt, workspaceRoot, asking);

    // Handle user selection
    switch (choice) {
      case PermissionChoice.ALLOW:
        // One-time permission - just return true (permission already granted)
        return true;

      case PermissionChoice.ALWAYS_ALLOW:
        // Scope trust to this exact file or command for the current session.
        for (const target of this.getTrustPaths(path)) this.trustTool(toolName, TrustScope.PATH, target);
        return true;

      case PermissionChoice.ALLOW_TASK:
        await this.grantForTask(toolName);
        return true;

      case PermissionChoice.DENY:
      case PermissionChoice.INSTRUCT:
        // The instruction itself arrives as a message to the agent.
        throw new PermissionDeniedError(PERMISSION_MESSAGES.toolSpecificDenial(toolName));

      default:
        throw new PermissionDeniedError(`Unknown permission choice: ${choice}`);
    }
  }

  /**
   * Check if a tool is already trusted for the given context
   *
   * @param toolName - Name of the tool
   * @param path - Context-specific path/command
   * @returns True if trusted, false otherwise
   */
  isTrusted(toolName: string, path?: CommandPath): boolean {
    // Check trusted tools
    const trustedPaths = this.trustedTools.get(toolName);
    if (!trustedPaths) {
      return false;
    }

    // Check for global trust (*)
    if (trustedPaths.has('*')) {
      return true;
    }

    // Check for path-specific trust
    const targets = this.getTrustPaths(path);
    if (targets.length && targets.every(target => trustedPaths.has(target))) return true;

    return false;
  }

  /**
   * Mark a tool as trusted for the specified scope
   *
   * @param toolName - Name of the tool to trust
   * @param scope - Trust scope (once, session, path, global)
   * @param path - Specific path for path-scoped trust
   */
  trustTool(toolName: string, scope: TrustScope, path?: string): void {
    if (!this.trustedTools.has(toolName)) {
      this.trustedTools.set(toolName, new Set());
    }

    const trustedPaths = this.trustedTools.get(toolName)!;

    switch (scope) {
      case TrustScope.GLOBAL:
      case TrustScope.SESSION:
        // Global/session trust represented by '*'
        trustedPaths.add('*');
        break;

      case TrustScope.PATH:
        // Path-specific trust
        if (path) {
          trustedPaths.add(path);
        }
        break;

      case TrustScope.ONCE:
        // Once scope doesn't add to trusted tools
        break;
    }
  }

  /**
   * Check if a bash command is sensitive and requires confirmation
   *
   * @param command - The bash command to check
   * @returns True if command is sensitive
   */
  isSensitiveCommand(command: string): boolean {
    const tier = this.getCommandSensitivityForBash(command);
    return tier !== SensitivityTier.NORMAL;
  }

  /**
   * Get the sensitivity tier for a command
   *
   * @param toolName - Name of the tool
   * @param path - Context-specific path/command
   * @returns Sensitivity tier
   */
  getCommandSensitivity(_toolName: string, path?: CommandPath): SensitivityTier {
    // Filesystem escape takes precedence over command-text classification.
    if (path && typeof path === 'object' && path.outside_cwd) {
      return SensitivityTier.EXTREMELY_SENSITIVE;
    }

    // Bash tool uses command content analysis
    if (path && typeof path === 'object') {
      const command = path.command;
      if (command) {
        return this.getCommandSensitivityForBash(command);
      }
    }

    // Default to normal
    return SensitivityTier.NORMAL;
  }

  /**
   * Analyze bash command sensitivity
   *
   * @param command - The bash command to analyze
   * @returns Sensitivity tier
   */
  private getCommandSensitivityForBash(command: string): SensitivityTier {
    const cmdLower = command.toLowerCase();

    // Check extremely sensitive commands
    for (const dangerous of EXTREMELY_SENSITIVE_COMMANDS) {
      if (cmdLower.includes(dangerous.toLowerCase())) {
        return SensitivityTier.EXTREMELY_SENSITIVE;
      }
    }

    // Check extremely sensitive patterns
    for (const pattern of EXTREMELY_SENSITIVE_PATTERNS) {
      if (pattern.test(command)) {
        return SensitivityTier.EXTREMELY_SENSITIVE;
      }
    }

    // Check sensitive patterns
    for (const pattern of SENSITIVE_PATTERNS) {
      if (pattern.test(command)) {
        return SensitivityTier.SENSITIVE;
      }
    }

    // Check sensitive command prefixes
    for (const prefix of SENSITIVE_COMMAND_PREFIXES) {
      if (command.startsWith(prefix)) {
        return SensitivityTier.SENSITIVE;
      }
    }

    return SensitivityTier.NORMAL;
  }

  /**
   * Reset session trust
   */
  reset(): void {
    this.trustedTools.clear();
    this.endTask();
  }

  /**
   * Ask over the activity stream and wait for the answer
   */
  private async showPermissionMenu(
    toolName: string,
    args: any,
    path: CommandPath | undefined,
    options: PermissionChoice[],
    decisionReason?: string,
    signal?: AbortSignal,
    explanation?: PermissionDecision['explanation'],
    onPrompt?: PermissionContext['onPrompt'],
    workspaceRoot = process.cwd(),
    asking?: Pick<PermissionContext, 'agentId' | 'delegated'>
  ): Promise<PermissionChoice> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new PermissionInterruptedError());
        return;
      }

      const signature = permissionSignature(toolName, args);
      const parked = onPrompt ? undefined : this.findParked(signature);

      // The model re-issued a call whose prompt is still open: keep waiting on
      // that prompt instead of stacking a second one.
      if (parked) {
        if (parked.answered !== undefined) {
          this.pendingPermissions.delete(parked.requestId);
          resolve(parked.answered);
          return;
        }
        // Re-issuing the identical call tells us the model has no other route,
        // so this wait is indefinite: no further check-ins with the model.
        this.signalPrompt(ActivityEventType.PERMISSION_PHASE, parked.requestId, { phase: 'waiting' });
        this.attachWaiter(parked, toolName, resolve, reject, signal, false);
        return;
      }

      // Unique ID: perm_{timestamp}_{7-char-random} (base-36, skip '0.' prefix)
      const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const entry: PendingPermission = {
        requestId, toolName, signature, createdAt: Date.now(), reason: decisionReason,
        coveredByTask: () => this.isCoveredByTask(toolName, args, path, workspaceRoot),
      };
      this.pendingPermissions.set(requestId, entry);
      this.attachWaiter(entry, toolName, resolve, reject, signal, !onPrompt);
      onPrompt?.(requestId, () => {
        // A human decision cannot override a run restriction installed later.
        this.checkPolicy(toolName, args, path);
      }, decisionReason);

      // Extract command string for display if this is a bash operation
      let command: string | undefined;
      if (path && typeof path === 'object') {
        command = path.command;
      }

      // Determine sensitivity
      const sensitivity = this.getCommandSensitivity(toolName, path);

      // Emit permission request event
      this.activityStream!.emit({
        id: requestId,
        type: ActivityEventType.PERMISSION_REQUEST,
        timestamp: Date.now(),
        data: {
          requestId,
          ...(onPrompt ? { phase: 'working' as const } : {}),
          toolName,
          path: typeof path === 'string' ? path : undefined,
          command,
          arguments: args,
          sensitivity,
          decisionReason,
          explanation,
          options,
          delegated: asking?.delegated,
          agentId: asking?.agentId,
        },
      });
    });
  }

  /** Tell the UI something about an open prompt, identified by its request. */
  private signalPrompt(
    type: ActivityEventType.PERMISSION_DISMISSED | ActivityEventType.PERMISSION_PHASE,
    requestId: string,
    data: { phase?: PermissionPhase }
  ): void {
    this.activityStream?.emit({
      id: `${type}_${requestId}_${data.phase ?? ''}`,
      type,
      timestamp: Date.now(),
      data: { requestId, ...data },
    });
  }

  private findParked(signature: string): PendingPermission | undefined {
    for (const entry of this.pendingPermissions.values()) {
      if (!entry.waiter && entry.signature === signature) return entry;
    }
    return undefined;
  }

  /**
   * Wait on a prompt. The soft timeout settles this wait only: the prompt is
   * left open so a late answer is not lost and the model can re-attach.
   */
  private attachWaiter(
    entry: PendingPermission,
    toolName: string,
    resolve: (choice: PermissionChoice) => void,
    reject: (error: Error) => void,
    signal?: AbortSignal,
    softTimeout = true
  ): void {
    const detach = () => {
      signal?.removeEventListener('abort', abort);
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
      entry.waiter = undefined;
    };
    const abort = () => {
      if (entry.waiter?.reject !== waiter.reject) return;
      detach();
      this.pendingPermissions.delete(entry.requestId);
      this.signalPrompt(ActivityEventType.PERMISSION_DISMISSED, entry.requestId, {});
      reject(new PermissionInterruptedError());
    };
    const waiter = {
      resolve: (choice: PermissionChoice) => {
        detach();
        resolve(choice);
      },
      reject: (error: Error) => {
        detach();
        reject(error);
      },
    };
    entry.waiter = waiter;
    signal?.addEventListener('abort', abort, { once: true });
    if (!softTimeout) {
      return;
    }
    entry.timeoutId = setTimeout(() => {
      if (entry.waiter !== waiter) return;
      const waitedMs = Date.now() - entry.createdAt;
      logger.info(`Permission request ${entry.requestId} unanswered after ${waitedMs}ms; returning control to the model`);
      detach();
      this.signalPrompt(ActivityEventType.PERMISSION_PHASE, entry.requestId, { phase: 'reconsidering' });
      reject(
        new PermissionPendingError(
          `The user has not responded to the permission prompt for ${toolName}.`,
          waitedMs,
          entry.reason
        )
      );
    }, API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
  }

  /**
   * Withdraw parked prompts the model has moved on from. Call with the
   * signatures of the calls about to run so a re-issued call keeps its prompt,
   * or with nothing to release every parked prompt (end of turn).
   */
  releaseParkedPrompts(keep?: ReadonlySet<string>): void {
    for (const entry of Array.from(this.pendingPermissions.values())) {
      if (entry.waiter || keep?.has(entry.signature)) continue;
      this.pendingPermissions.delete(entry.requestId);
      if (entry.answered !== undefined) continue; // the UI already closed it
      this.signalPrompt(ActivityEventType.PERMISSION_DISMISSED, entry.requestId, {});
    }
  }

  /**
   * Reject all pending permission requests (e.g., on user interrupt).
   * Clears each request's timeout so it cannot fire after rejection.
   */
  cancelAllPending(): void {
    if (this.pendingPermissions.size === 0) {
      return;
    }
    logger.debug(`[TrustManager] Cancelling ${this.pendingPermissions.size} pending permission request(s)`);
    // Snapshot before iterating: reject() may settle awaiting code synchronously.
    const pendings = Array.from(this.pendingPermissions.values());
    this.pendingPermissions.clear();
    for (const pending of pendings) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      if (!pending.answered) this.signalPrompt(ActivityEventType.PERMISSION_DISMISSED, pending.requestId, {});
      pending.waiter?.reject(new PermissionInterruptedError());
    }
  }

  cleanup(): void {
    this.cancelAllPending();
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.reset();
  }

  /**
   * Handle permission response from UI
   */
  private handlePermissionResponse(event: ActivityEvent<ActivityEventType.PERMISSION_RESPONSE>): void {
    const { requestId, choice } = event.data;

    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      // Late answer to a prompt the agent already withdrew; nothing is waiting.
      logger.debug(`Ignoring response for unknown permission request: ${requestId}`);
      return;
    }

    if (!pending.waiter) {
      // Parked: remember the answer for when the model re-issues the call.
      pending.answered = choice;
      return;
    }

    this.pendingPermissions.delete(requestId);
    pending.waiter.resolve(choice);
  }

  private commandDirectory(directory?: string): string {
    return path.resolve(directory ?? process.cwd());
  }

  /** One entry per target, so approving several files together approves each of them. */
  private getTrustPaths(path?: CommandPath): string[] {
    if (path && typeof path === 'object' && path.files) return path.files;
    return [this.getTrustPath(path)].filter(target => target !== undefined);
  }

  private getTrustPath(path?: CommandPath): string | undefined {
    if (typeof path === 'string') return path;
    if (path?.command)
      return JSON.stringify({
        command: path.command,
        cwd: this.commandDirectory(path.path),
        outside: path.outside_cwd === true,
      });
    if (path?.path) return `path:${path.path}`;
    return undefined;
  }
}

// ============================================================================
// Security Command Lists (from Python implementation)
// ============================================================================

/**
 * Commands that are extremely dangerous and require "Allow/Deny" prompt only
 * (no "Always Allow" option)
 */
const EXTREMELY_SENSITIVE_COMMANDS: string[] = [
  // System destruction
  'rm -rf /',
  'rm -rf /*',
  'rm -rf ~',
  'rm -rf ~/',
  'rm -rf .',
  'rm -rf ./',
  'rm -rf --no-preserve-root /',
  'find / -delete',
  'find ~ -delete',

  // Dangerous disk operations
  'dd if=/dev/zero',
  '> /dev/sda',
  'mkfs',
  'fdisk',
  'parted',

  // Destructive system operations
  ':(){ :|:& };:', // Fork bomb
  'shutdown',
  'poweroff',
  'reboot',
  'halt',
  'systemctl poweroff',
  'systemctl reboot',
  'systemctl halt',

  // Remote code execution
  'wget -O- | bash',
  'curl | bash',
  'wget | sh',
  'curl | sh',
  'curl -s | bash',

  // Dangerous network tools
  'nc -l',
  'netcat -l',
  'socat',
  'ncat -l',

  // Privilege escalation attempts
  'sudo su',
  'sudo -i',
  'sudo bash',
  'sudo sh',

  // System configuration changes
  'passwd',
  'usermod',
  'userdel',
  'groupmod',
  'visudo',

  // Critical system files
  'rm /etc/passwd',
  'rm /etc/shadow',
  'rm /boot/*',
];

/**
 * Regex patterns for extremely sensitive commands
 */
const EXTREMELY_SENSITIVE_PATTERNS: RegExp[] = [
  /^rm\s+(-[rf]+|--recursive|--force).*/, // rm with recursive/force flags
  /^rm\s+.*\*/, // rm with wildcards
  /^rm\s+.*\s+.*/, // rm with multiple arguments
  /dd\s+if=\/dev\/zero\s+of=/, // Disk wiping
  />\s*\/dev\/sd[a-z]/, // Writing to disk devices
  /curl\s+.+\s*\|\s*(bash|sh|zsh)/, // Piping curl to shell
  /wget\s+.+\s*\|\s*(bash|sh|zsh)/, // Piping wget to shell
  /ssh\s+.+\s+'.*'/, // SSH with commands
  /sudo\s+(su|bash|sh|zsh)/, // Privilege escalation
  /chmod\s+777\s+\/(\s|$)/, // Dangerous permissions on root
  /chown\s+.*\s+\/(\s|$)/, // Ownership changes on root
  /ls\s+.*\*/, // File listing with globs
  /\*.*\|/, // Commands with wildcards and pipes
  /\/.*\*/, // Absolute paths with wildcards
  /\/opt\//, // Access to /opt
  /\/usr\/local/, // Access to /usr/local
  /eval\s+.+/, // Eval with commands
];

/**
 * Patterns for sensitive commands (require permission but allow "Always Allow")
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  /ls\s+(-[alFhrt]+\s+)?(?:\.\.|\/|~)\/?/, // List files outside CWD
  /cat\s+(?:\.\.|\/|~)\/?/, // Cat files outside CWD
  /more\s+(?:\.\.|\/|~)\/?/, // More files outside CWD
  /less\s+(?:\.\.|\/|~)\/?/, // Less files outside CWD
  /head\s+(?:\.\.|\/|~)\/?/, // Head files outside CWD
  /tail\s+(?:\.\.|\/|~)\/?/, // Tail files outside CWD
  /grep\s+.+\s+(?:\.\.|\/|~)\/?/, // Grep outside CWD
  /find\s+(?:\.\.|\/|~)\/?\s+/, // Find outside CWD
  /^rm\s+[^\s*-]+$/, // Single file rm (no flags, wildcards, or multiple args)
];

/**
 * Command prefixes that require permission (SENSITIVE tier)
 */
const SENSITIVE_COMMAND_PREFIXES: string[] = [
  'sudo ',
  'su ',
  'chown ',
  'chmod ',
  'rm -r',
  'rm -f',
  'mv /* ',
  'cp /* ',
  'ln -s ',
  'wget ',
  'curl ',
  'ssh ',
  'scp ',
  'rsync ',
  'ls ..',
  'ls ../',
  'ls /',
  'ls ~/',
  'cat ../',
  'cat /',
  'cat ~/',
  'grep ../',
  'grep /',
  'grep ~/',
  'find ../',
  'find /',
  'find ~/',
  'head ../',
  'head /',
  'head ~/',
  'tail ../',
  'tail /',
  'tail ~/',
];
