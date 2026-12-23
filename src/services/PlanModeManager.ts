/**
 * PlanModeManager - Central authority for plan mode state
 *
 * Manages the plan mode lifecycle: entering read-only exploration mode,
 * writing plans, requesting user approval, and transitioning back to
 * implementation mode.
 */

import { whileAwaitingUser } from './awaitingUser.js';
import { ActivityStream } from './ActivityStream.js';
import { ActivityEventType } from '../types/index.js';
import { logger } from './Logger.js';
import { InteractionUnavailableError, type RunPolicyManager } from './RunPolicyManager.js';

/**
 * Plan approval options. `reject` turns the plan down without saying what to change.
 */
export type PlanApprovalChoice = 'approve' | 'approve_clear_context' | 'feedback' | 'reject';

/**
 * Plan approval response from user
 */
export interface PlanApprovalResponse {
  choice: PlanApprovalChoice;
  feedback?: string;
}

/**
 * Plan mode state
 */
export interface PlanModeState {
  active: boolean;
  planFilePath: string | null;
  planContent: string | null;
  enteredAt: number | null;
}

/**
 * Allowed tools during plan mode (read-only + plan-specific). Memory lives outside
 * the project, and planning is when users explain constraints and decisions.
 */
const PLAN_MODE_ALLOWED_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'ls',
  'tree',
  'agent',
  'list-models',
  'memory',
  'ask-user-question',
  'write-plan',
  'exit-plan-mode',
]);

export class PlanModeManager {
  private state: PlanModeState;
  private activityStream: ActivityStream;
  private readonly listeners = new Set<() => void>();
  private pendingApproval: {
    requestId: string;
    resolve: (response: PlanApprovalResponse) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(
    activityStream: ActivityStream,
    private readonly runPolicyManager?: RunPolicyManager
  ) {
    this.activityStream = activityStream;
    this.state = {
      active: false,
      planFilePath: null,
      planContent: null,
      enteredAt: null,
    };

    // Listen for approval responses from the UI
    this.activityStream.subscribe(ActivityEventType.PLAN_APPROVAL_RESPONSE, (event) => {
      const { requestId, choice, feedback } = event.data;
      if (this.pendingApproval?.requestId !== requestId) return;
      const { resolve } = this.pendingApproval!;
      this.pendingApproval = null;
      resolve({ choice, feedback });
    });

    // Withdraw a pending approval when the user interrupts the agent, so the
    // awaiting tool unwinds instead of blocking forever.
    this.activityStream.subscribe(ActivityEventType.USER_INTERRUPT_INITIATED, () => {
      this.withdrawApproval('Plan approval interrupted');
    });
  }

  /** Hear when plan mode begins and ends. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /**
   * Enter plan mode - restricts tools to read-only set
   */
  enterPlanMode(): void {
    if (this.state.active) {
      logger.warn('[PlanModeManager] Already in plan mode');
      return;
    }

    this.state = {
      active: true,
      planFilePath: null,
      planContent: null,
      enteredAt: Date.now(),
    };

    this.activityStream.emit({
      id: `plan_mode_${Date.now()}`,
      type: ActivityEventType.PLAN_MODE_ENTERED,
      timestamp: Date.now(),
      data: {},
    });

    this.listeners.forEach(listener => listener());
    logger.debug('[PlanModeManager] Plan mode entered');
  }

  /**
   * Exit plan mode - resets state
   */
  exitPlanMode(): void {
    this.state = {
      active: false,
      planFilePath: null,
      planContent: null,
      enteredAt: null,
    };

    this.listeners.forEach(listener => listener());
    logger.debug('[PlanModeManager] Plan mode exited');
  }

  /**
   * Check if plan mode is active
   */
  isActive = (): boolean => this.state.active;

  /**
   * Get the current plan mode state
   */
  getState(): Readonly<PlanModeState> {
    return { ...this.state };
  }

  /**
   * Store the plan content and file path
   */
  setPlan(filePath: string, content: string): void {
    this.state.planFilePath = filePath;
    this.state.planContent = content;
    logger.debug(`[PlanModeManager] Plan set: ${filePath}`);
  }

  /**
   * Check if a plan has been written
   */
  hasPlan(): boolean {
    return this.state.planContent !== null && this.state.planFilePath !== null;
  }

  /**
   * Request user approval of the plan for the call that asks, which shows as
   * waiting meanwhile. Emits PLAN_APPROVAL_REQUEST and blocks until
   * PLAN_APPROVAL_RESPONSE received.
   */
  async requestApproval(callId?: string): Promise<PlanApprovalResponse> {
    if (!this.state.planContent || !this.state.planFilePath) {
      throw new Error('No plan to approve - write a plan first with write-plan');
    }

    // Like a dangerous operation, a plan goes to the operator even in Allow-all:
    // otherwise plan mode could not end once that mode was turned on.
    if (this.runPolicyManager && !this.runPolicyManager.isPermissionPromptAvailable()) {
      throw new InteractionUnavailableError('plan approval');
    }

    this.withdrawApproval('Superseded by a newer plan');
    const requestId = `plan_approval_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const { planFilePath, planContent } = this.state;
    return whileAwaitingUser(this.activityStream, callId, () => new Promise<PlanApprovalResponse>((resolve, reject) => {
      this.pendingApproval = { requestId, resolve, reject };
      this.activityStream.emit({
        id: requestId,
        type: ActivityEventType.PLAN_APPROVAL_REQUEST,
        timestamp: Date.now(),
        data: { requestId, planFilePath, planContent },
      });
      logger.debug('[PlanModeManager] Approval requested, waiting for response...');
    }));
  }

  /** Take back an open approval request. Plan mode itself does not change. */
  private withdrawApproval(reason: string): void {
    if (!this.pendingApproval) return;
    const { requestId, reject } = this.pendingApproval;
    this.pendingApproval = null;
    this.activityStream.emit({
      id: `${requestId}_dismissed`,
      type: ActivityEventType.PLAN_APPROVAL_DISMISSED,
      timestamp: Date.now(),
      data: { requestId },
    });
    reject(new Error(reason));
  }

  /**
   * Reset plan mode state completely
   */
  reset(): void {
    this.withdrawApproval('Plan mode reset');
    this.exitPlanMode();
  }

  /**
   * Check if a tool is allowed during plan mode
   */
  isToolAllowed(toolName: string): boolean {
    if (!this.state.active) return true;
    return PLAN_MODE_ALLOWED_TOOLS.has(toolName);
  }
}
