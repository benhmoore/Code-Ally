/**
 * ExitPlanModeTool - Exit plan mode and present plan for user approval
 *
 * Validates that a plan has been written, then requests user approval.
 * Approval restores full tool access for implementation. Feedback goes back to
 * the model, and a rejection ends the turn; both leave plan mode on.
 */

import { BaseTool } from './BaseTool.js';
import { ToolResult, FunctionDefinition } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { logger } from '../services/Logger.js';
import type { PlanApprovalResponse } from '../services/PlanModeManager.js';
import { PlanRejectedError } from '../security/PathSecurity.js';
import { formatError } from '../utils/errorUtils.js';

export class ExitPlanModeTool extends BaseTool {
  readonly name = 'exit-plan-mode';
  readonly description =
    'Present the plan for user approval. Plan mode ends when the user approves; otherwise it stays on so you can revise the plan.';
  /** Flips an in-process mode flag; touches nothing requiring authorization. */
  readonly capabilities = [] as const;

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    };
  }

  protected async executeImpl(_args: any): Promise<ToolResult> {
    const registry = ServiceRegistry.getInstance();
    const planModeManager = registry.get('plan_mode_manager');

    if (!planModeManager) {
      return {
        success: false,
        error: 'PlanModeManager not available',
        error_type: 'system_error',
      };
    }

    if (!planModeManager.isActive()) {
      return {
        success: false,
        error: 'Not in plan mode. Call enter-plan-mode first.',
        error_type: 'validation_error',
      };
    }

    if (!planModeManager.hasPlan()) {
      return {
        success: false,
        error: 'No plan has been written yet. Use write-plan to write your plan before exiting plan mode.',
        error_type: 'validation_error',
      };
    }

    let response: PlanApprovalResponse;
    try {
      // Blocks until the user answers. Only an approval ends plan mode: a plan
      // that is turned down, or an interrupted request, must not unlock editing.
      response = await planModeManager.requestApproval(this.currentCallId);
    } catch (error) {
      return {
        success: false,
        error: `Plan approval failed: ${formatError(error)}`,
        error_type: 'system_error',
      };
    }
    logger.debug(`[ExitPlanModeTool] Plan answer: ${response.choice}`);

    if (response.choice === 'reject') throw new PlanRejectedError();
    if (response.choice === 'feedback') {
      return {
        success: true,
        error: '',
        content: `The user wants changes to the plan:\n\n${response.feedback}`,
        display_content: `Changes requested: ${response.feedback}`,
        system_reminder:
          'Plan mode is still active. Revise the plan with write-plan based on this feedback, then call exit-plan-mode again.',
      };
    }

    const { planFilePath } = planModeManager.getState();
    planModeManager.exitPlanMode();
    // Restore full tool access for the next request.
    registry.get('tool_manager')?.clearDefinitionsCache();
    if (response.choice === 'approve_clear_context') {
      // Runs once this call's result is in the conversation, before the model is asked again.
      registry.get('agent')?.requestCompaction({ customInstructions: `Keep the approved plan. It is saved in ${planFilePath}.` })
        .catch(error => logger.warn('[ExitPlanModeTool] Compaction after approval failed:', formatError(error)));
    }
    return response.choice === 'approve'
      ? {
          success: true,
          error: '',
          content: 'Plan approved. Proceed with implementation.',
          display_content: 'Plan approved',
          system_reminder: 'The user has approved your plan. Proceed with implementation following the plan you wrote.',
        }
      : {
          success: true,
          error: '',
          content: 'Plan approved with context clearing. Proceed with implementation.',
          display_content: 'Plan approved, and the conversation before it is being summarized',
          system_reminder: 'The user has approved your plan and requested context clearing. Proceed with implementation following the plan you wrote.',
        };
  }
}
