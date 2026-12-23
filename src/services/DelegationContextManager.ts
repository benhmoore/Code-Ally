/**
 * DelegationContextManager - Centralized delegation state tracking
 *
 * Manages lifecycle metadata for active delegations. Supports concurrent
 * delegations.
 *
 * Core responsibilities:
 * - Track all active delegations across the system
 * - Manage delegation lifecycle: register → transitionToCompleting → clear
 *
 * Thread Safety:
 * JavaScript is single-threaded, so no synchronization primitives are needed.
 * However, methods are not re-entrant - avoid calling manager methods from
 * within callbacks or event handlers that might trigger recursion.
 */

import { PooledAgent } from './AgentPoolService.js';
import { logger } from './Logger.js';
import { AGENT_CONFIG } from '../config/constants.js';

/**
 * Lifecycle state of a delegation
 * - executing: Agent is actively processing the task
 * - completing: Agent finished execution, parent processing result
 */
export type DelegationState = 'executing' | 'completing';

/**
 * Context tracking for a single delegation
 */
export interface DelegationContext {
  /** Unique identifier for this delegation (tool call ID) */
  callId: string;
  /** Tool that initiated the delegation ('agent' or 'sessions') */
  toolName: string;
  /** Current lifecycle state */
  state: DelegationState;
  /** The pooled agent handling this delegation */
  pooledAgent: PooledAgent;
  /** Timestamp when delegation started (for ordering) */
  timestamp: number;
}

/**
 * DelegationContextManager manages delegation state tracking
 *
 * It records each delegation from the start of its call until the parent has
 * processed the result.
 */
export class DelegationContextManager {
  /** Map of call ID to delegation context */
  private contexts: Map<string, DelegationContext> = new Map();

  /**
   * Register a new delegation
   *
   * Adds a delegation context in 'executing' state. This should be called
   * when an agent delegation starts (e.g., AgentTool.execute begins).
   *
   * @param callId - Unique identifier for this delegation (tool call ID)
   * @param toolName - Tool initiating the delegation ('agent', 'sessions')
   * @param pooledAgent - The pooled agent handling this delegation
   */
  register(callId: string, toolName: string, pooledAgent: PooledAgent): void {
    // Validate state transition - warn if callId already exists
    if (this.contexts.has(callId)) {
      logger.warn(
        `[DELEGATION_CONTEXT] register: callId=${callId} tool=${toolName} already exists (state=${this.contexts.get(callId)?.state}). Overwriting.`
      );
    }

    // Check concurrent delegation limit
    if (this.contexts.size >= AGENT_CONFIG.MAX_CONCURRENT_DELEGATIONS) {
      logger.warn(
        `[DELEGATION_CONTEXT] register: max concurrent delegations (${AGENT_CONFIG.MAX_CONCURRENT_DELEGATIONS}) reached. Current: ${this.contexts.size}. Proceeding anyway.`
      );
    }

    const context: DelegationContext = {
      callId,
      toolName,
      state: 'executing',
      pooledAgent,
      timestamp: Date.now(),
    };

    this.contexts.set(callId, context);

    logger.debug(
      `[DELEGATION_CONTEXT] register: callId=${callId} tool=${toolName} state=executing`
    );
  }

  /**
   * Transition delegation from 'executing' to 'completing'
   *
   * Marks the delegation as completing when the agent finishes execution.
   * The delegation remains tracked until clear() is called.
   *
   * @param callId - Call ID of the delegation to transition
   */
  transitionToCompleting(callId: string): void {
    const context = this.contexts.get(callId);

    if (!context) {
      logger.warn(
        `[DELEGATION_CONTEXT] transitionToCompleting: callId=${callId} not found. Cannot transition.`
      );
      return;
    }

    // Validate state transition
    if (context.state !== 'executing') {
      logger.warn(
        `[DELEGATION_CONTEXT] transitionToCompleting: callId=${callId} tool=${context.toolName} invalid transition from state=${context.state}. Expected 'executing'.`
      );
    }

    context.state = 'completing';

    logger.debug(
      `[DELEGATION_CONTEXT] transitionToCompleting: callId=${callId} tool=${context.toolName} state=completing`
    );
  }

  /**
   * Clear (remove) a delegation
   *
   * Removes the delegation from tracking. This should be called when the
   * parent tool finishes processing the agent's result.
   *
   * @param callId - Call ID of the delegation to clear
   */
  clear(callId: string): void {
    const context = this.contexts.get(callId);

    if (!context) {
      logger.warn(
        `[DELEGATION_CONTEXT] clear: callId=${callId} not found. Nothing to clear.`
      );
      return;
    }

    this.contexts.delete(callId);

    logger.debug(
      `[DELEGATION_CONTEXT] clear: callId=${callId} tool=${context.toolName} removed`
    );
  }

  /**
   * Get a delegation context by call ID
   *
   * Returns the full delegation context for the given call ID, or undefined if not found.
   * This is useful for accessing delegation metadata like timestamp.
   *
   * @param callId - Call ID of the delegation to retrieve
   * @returns DelegationContext if found, undefined otherwise
   */
  getContext(callId: string): DelegationContext | undefined {
    return this.contexts.get(callId);
  }

  /**
   * Get all active delegations for debugging
   *
   * Returns array of all delegations in 'executing' or 'completing' state,
   * sorted by timestamp (newest first).
   *
   * @returns Array of active delegation contexts
   */
  getAllActive(): DelegationContext[] {
    return Array.from(this.contexts.values())
      .filter(ctx => ctx.state === 'executing' || ctx.state === 'completing')
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  /**
   * Get all delegations (including inactive) for debugging
   *
   * @returns Array of all delegation contexts
   */
  getAll(): DelegationContext[] {
    return Array.from(this.contexts.values()).sort((a, b) => b.timestamp - a.timestamp);
  }

  /**
   * Check if a delegation exists
   *
   * @param callId - Call ID to check
   * @returns True if delegation exists
   */
  has(callId: string): boolean {
    return this.contexts.has(callId);
  }

  /**
   * Clear all delegations (used when agent is reused from pool)
   *
   * When an agent is released to the pool and later reused for a new task, the
   * delegations of its previous task must not be counted as its own.
   *
   * Use with caution outside of pool reuse - may leave active agents in inconsistent state.
   */
  clearAll(): void {
    const count = this.contexts.size;
    this.contexts.clear();

    if (count > 0) {
      logger.debug(`[DELEGATION_CONTEXT] clearAll: removed ${count} contexts (pool cleanup)`);
    }
  }

  /**
   * Get statistics for monitoring
   *
   * @returns Statistics object
   */
  getStats(): {
    total: number;
    executing: number;
    completing: number;
    byTool: Record<string, number>;
  } {
    const stats = {
      total: this.contexts.size,
      executing: 0,
      completing: 0,
      byTool: {} as Record<string, number>,
    };

    for (const context of this.contexts.values()) {
      if (context.state === 'executing') {
        stats.executing++;
      } else if (context.state === 'completing') {
        stats.completing++;
      }

      stats.byTool[context.toolName] = (stats.byTool[context.toolName] || 0) + 1;
    }

    return stats;
  }

  /**
   * Check for stale delegations and log warnings
   *
   * Identifies delegations that have been active longer than the stale threshold.
   * This helps detect stuck or hung agents that may need manual intervention.
   *
   * @returns Array of stale delegation contexts
   */
  checkStaleDelegations(): DelegationContext[] {
    const now = Date.now();
    const staleDelegations: DelegationContext[] = [];

    for (const context of this.contexts.values()) {
      const age = now - context.timestamp;
      if (age > AGENT_CONFIG.DELEGATION_STALE_THRESHOLD) {
        staleDelegations.push(context);
        logger.warn(
          `[DELEGATION_CONTEXT] Stale delegation detected: callId=${context.callId} tool=${context.toolName} age=${Math.round(age / 1000)}s state=${context.state}`
        );
      }
    }

    return staleDelegations;
  }
}
