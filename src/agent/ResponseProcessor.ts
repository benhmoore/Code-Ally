import { isApprovalDelay } from '../utils/toolStatus.js';
import { decideContinuation } from './ContinuationPolicy.js';
/**
 * ResponseProcessor - Handles LLM response parsing and validation
 *
 * Core responsibilities:
 * - Process LLM responses (text and tool calls)
 * - Handle partial responses and HTTP errors
 * - Validate tool calls and manage retry logic
 * - Process tool execution responses
 * - Handle empty responses with continuation prompts
 *
 * This class extracts response processing logic from Agent to maintain
 * separation of concerns and improve testability.
 */

import { LLMResponse } from '../llm/ModelClient.js';
import { isOutputLimited } from '../llm/responseCompletion.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { MessageValidator } from './MessageValidator.js';
import { RequiredToolTracker } from './RequiredToolTracker.js';
import { RequirementValidator } from './RequirementTracker.js';
import { InterruptionManager } from './InterruptionManager.js';
import type { CycleInfo } from './LoopDetector.js';
import { ConversationManager } from './ConversationManager.js';
import { Message, ActivityEventType, ToolCallContext } from '../types/index.js';
import { logger } from '../services/Logger.js';
import { PERMISSION_MESSAGES } from '../config/constants.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import {
  createHttpErrorReminder,
  createEmptyResponseReminder,
  createEmptyAfterToolsReminder,
  createOutputLimitReminder,
  createOutputTruncatedReminder,
  createRequirementsNotMetReminder,
} from '../utils/messageUtils.js';

/**
 * Context for response processing containing all necessary callbacks and dependencies.
 *
 * Callbacks are organized into functional groups:
 * - Identity & Persistence: generateId, autoSaveSession
 * - LLM Communication: getLLMResponse
 * - Tool Execution: executeToolCalls, recordToolCalls
 * - Cycle Detection: detectCycles, recordToolCalls
 * - Context Management: getContextUsagePercentage, ensureContextRoom, cleanupEphemeralMessages
 * - Turn Management: clearCurrentTurn, startToolExecution
 */
/** The provider failed again after the bounded partial-stream continuation. */
export class ModelStreamRecoveryError extends Error {
  readonly code = 'model_stream_recovery_exhausted';
  constructor(reason: string) {
    super(`Model stream failed after one recovery attempt: ${reason}`);
    this.name = 'ModelStreamRecoveryError';
  }
}

export interface ResponseContext {
  /** Agent instance ID for logging */
  instanceId: string;
  /** Whether this is a delegated agent */
  isDelegatedAgent: boolean;
  /** Parent tool call ID (for nested agents) */
  parentCallId?: string;
  /** Base agent prompt (for determining agent type in events) */
  baseAgentPrompt?: string;
  agentName?: string;
  /** Function to generate unique IDs */
  generateId: () => string;
  /** Callback to save session after state changes */
  autoSaveSession: () => void;
  /** Callback to get LLM response for continuations/retries */
  getLLMResponse: () => Promise<LLMResponse>;
  waitForApprovals?: () => Promise<boolean>;
  /** Authoritative terminal outcome for this response's owning run, if any. */
  getTerminalResponse?: () => string | undefined;
  /** Callback to process tool execution (delegates to ToolOrchestrator) */
  executeToolCalls: (
    toolCalls: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: Record<string, any> };
    }>,
    cycles: Map<string, CycleInfo>
  ) => Promise<Array<{ success: boolean; [key: string]: any }>>;
  /** Callback to detect cycles before tool execution */
  detectCycles: (toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: Record<string, any> };
  }>) => Map<string, CycleInfo>;
  /** Classify failures after their actual outcomes have been recorded. */
  detectRecordedFailures: (toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: Record<string, any> };
  }>) => Map<string, CycleInfo>;
  /** Callback to record tool calls for cycle detection */
  recordToolCalls: (
    toolCalls: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: Record<string, any> };
    }>,
    results: Array<{ success: boolean; [key: string]: any }>
  ) => void;
  /** Stop this response and let Agent perform bounded internal recovery. */
  interruptForToolLoop: (reason: string) => void;
  /** Callback to clear cycle detection if pattern broken */
  /** Callback to clear current turn (for redundancy detection) */
  clearCurrentTurn: () => void;
  /** Callback to start tool execution (creates abort controller) */
  startToolExecution: () => void;
  /** Callback to clean up ephemeral messages */
  cleanupEphemeralMessages: () => void;
  /** Callback to ensure context room before adding retry/continuation messages */
  ensureContextRoom: () => Promise<void>;
  /** Force semantic reclamation when the provider exhausts its output budget. */
  reclaimContext: () => Promise<void>;
}

/** What a recorded reply keeps of the reasoning before it. */
const reasoningOf = ({ thinking, thoughtTiming }: LLMResponse): Pick<Message, 'thinking' | 'thinkingStartTime' | 'thinkingEndTime'> =>
  ({ thinking, ...thoughtTiming });

/**
 * Result of processing an LLM response
 */
export interface ResponseResult {
  /** Final text response to return to caller */
  content: string;
  /** Whether the response was interrupted */
  interrupted?: boolean;
}

/**
 * Processes LLM responses and coordinates validation/retry logic
 */
export class ResponseProcessor {
  constructor(
    private messageValidator: MessageValidator,
    private activityStream: ActivityStream,
    private interruptionManager: InterruptionManager,
    private conversationManager: ConversationManager,
    private requiredToolTracker: RequiredToolTracker,
    private requirementValidator: RequirementValidator
  ) {}

  /**
   * Process LLM response (handles both tool calls and text)
   *
   * This is the main entry point for response processing. It handles:
   * - Partial response continuation (HTTP errors)
   * - Tool call validation with retry logic
   * - Empty response handling
   * - Tool call processing
   * - Text-only response processing
   *
   * NOTE: Interruptions (cancel, interjection, timeout) are handled by Agent.ts
   * before calling this method, as they require Agent-specific state management.
   *
   * @param response - LLM response to process
   * @param context - Processing context with callbacks
   * @param isRetry - Whether this is a retry after empty/error response
   * @returns Final text response
   */
  async processLLMResponse(
    response: LLMResponse,
    context: ResponseContext,
    isRetry: boolean = false
  ): Promise<string> {
    // Agent checks before delegation, but an interjection can land in the small
    // handoff window between that check and this method. Observe it again before
    // any response-repair path mutates history; otherwise a clean cancellation
    // can be mistaken for an empty/partial model failure and append bogus
    // continuation messages before Agent resumes with the queued input.
    const pendingInterruption = this.checkForInterruption();
    if (pendingInterruption !== null) return pendingInterruption;
    const terminalResponse = context.getTerminalResponse?.();
    if (decideContinuation({ terminal: terminalResponse !== undefined }) === 'terminal') {
      return this.recordTextResponse({ role: 'assistant', content: terminalResponse! }, context);
    }

    if (response.error && response.partial && isRetry) {
      // Keep incomplete work inspectable, but never present a second broken
      // stream as a successfully completed assistant response or execute its
      // potentially incomplete tool calls.
      if (response.content || response.thinking) {
        this.conversationManager.addMessage({
          role: 'assistant', content: response.content || '', ...reasoningOf(response),
          timestamp: Date.now(), metadata: { agentName: context.agentName, partial: true },
        });
      }
      throw new ModelStreamRecoveryError(response.error_message || 'Connection lost before the response completed');
    }

    // GAP 2: Partial response due to HTTP error (mid-stream interruption)
    // Detect partial responses that were interrupted by HTTP 500/503 errors
    // If we have partial content/tool_calls, continue from where we left off
    if (response.error && response.partial && !isRetry) {
      const hasContent = response.content && response.content.trim().length > 0;
      const hasToolCalls = response.tool_calls && response.tool_calls.length > 0;

      if (hasContent || hasToolCalls) {
        logger.debug(`[CONTINUATION] Gap 2: Partial response due to HTTP error - prodding model to continue (content=${hasContent}, toolCalls=${hasToolCalls})`);
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Partial response due to HTTP error - attempting continuation');
        logger.debug(`[AGENT_RESPONSE] Partial response details: content=${hasContent}, toolCalls=${hasToolCalls}`);

        // Add the partial assistant response to conversation history
        const assistantMessage: Message = {
          role: 'assistant',
          content: response.content || '',
          tool_calls: response.tool_calls?.map(tc => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments,
            },
          })),
          ...reasoningOf(response),
          timestamp: Date.now(),
          metadata: {
            agentName: context.agentName,
            partial: true,
          },
        };
        this.conversationManager.addMessage(assistantMessage);

        // Add continuation prompt mentioning the error
        // PERSIST: false - Ephemeral, one-time continuation signal after HTTP error
        const continuationPrompt = createHttpErrorReminder(response.error_message || 'Unknown error');
        this.conversationManager.addMessage(continuationPrompt);

        // Check for interruption before requesting continuation
        const interruptMessage = this.checkForInterruption();
        if (interruptMessage !== null) {
          logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Agent interrupted before partial HTTP error continuation - stopping');
          return interruptMessage;
        }

        // Get continuation from LLM
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Requesting continuation after partial HTTP error response...');
        const continuationResponse = await context.getLLMResponse();

        // Process continuation (mark as retry to prevent infinite loop)
        return await this.processLLMResponse(continuationResponse, context, true);
      }
    }

    // GAP 3: Tool call validation errors
    // Detect validation errors where tool calls are malformed (missing function name, invalid JSON, etc.)
    // Add assistant's response with malformed calls to history and request continuation with error details
    const validationResult = this.messageValidator.validate(response, isRetry);

    if (!validationResult.isValid && !isRetry) {
      // Log the validation attempt
      this.messageValidator.logAttempt(validationResult.errors);

      // Add the assistant's response with malformed tool calls to conversation history
      const assistantMessage: Message = {
        role: 'assistant',
        content: response.content || '',
        tool_calls: response.tool_calls?.map(tc => ({
          id: tc.id,
          type: 'function' as const,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments,
          },
        })),
        ...reasoningOf(response),
        timestamp: Date.now(),
        metadata: {
          agentName: context.agentName,
        },
      };
      this.conversationManager.addMessage(assistantMessage);

      // Ensure context room before adding retry message
      await context.ensureContextRoom();

      // Add continuation prompt with validation error details
      const continuationPrompt = this.messageValidator.createValidationRetryMessage(validationResult.errors);
      this.conversationManager.addMessage(continuationPrompt);

      // Check for interruption before requesting continuation
      const interruptMessage = this.checkForInterruption();
      if (interruptMessage !== null) {
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Agent interrupted before validation error continuation - stopping');
        return interruptMessage;
      }

      // Get continuation from LLM
      logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Requesting continuation after validation errors...');
      const continuationResponse = await context.getLLMResponse();

      // Process continuation (mark as retry to prevent infinite loop)
      return await this.processLLMResponse(continuationResponse, context, true);
    }

    // Check for error (non-partial, non-validation errors)
    if (response.error && !response.partial && !response.tool_call_validation_failed) {
      const errorContent = response.content || 'An error occurred';
      logger.debug('[RESPONSE_PROCESSOR]', context.instanceId, 'Returning error response. Content length:', errorContent.length);
      logger.debug('[RESPONSE_PROCESSOR]', context.instanceId, 'Error content preview:', errorContent.substring(0, 200));

      return errorContent;
    }

    // Extract tool calls
    const toolCalls = response.tool_calls || [];
    const content = response.content || '';

    // Log LLM response to trace tool call origins
    logger.debug('[AGENT] LLM response - hasContent:', !!response.content, 'toolCallCount:', toolCalls.length);
    if (toolCalls.length > 0) {
      logger.debug('[AGENT] Tool calls from LLM:');
      toolCalls.forEach((tc, idx) => {
        logger.debug(`  [${idx}] ${tc.function.name}(${JSON.stringify(tc.function.arguments)}) id:${tc.id}`);
      });
    }

    // Text cannot finish a turn with live approvals. Sleep on the decision,
    // then request a new answer grounded in the actual outcome.
    if (!toolCalls.length && context.waitForApprovals) {
      const delivered = await context.waitForApprovals();
      const interrupted = this.checkForInterruption();
      if (interrupted !== null) return interrupted;
      if (delivered) return this.processLLMResponse(await context.getLLMResponse(), context);
    }

    // GAP 1: Truly empty response (no content AND no tool calls)
    // Detect when the model provides neither text nor tool calls
    // Note: Empty content WITH tool calls is valid - the model can directly call tools
    if (!content.trim() && toolCalls.length === 0 && !isRetry) {
      logger.debug('[CONTINUATION] Gap 1: Truly empty response (no content, no tools) - prodding model to continue');
      logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Truly empty response (no content, no tools) - attempting continuation');

      // First, add the assistant's empty response to conversation history
      // This allows the model to see it provided nothing and should continue
      const assistantMessage: Message = {
        role: 'assistant',
        content: '', // Truly empty - no content, no tool calls
        // No tool_calls since toolCalls.length === 0
        ...reasoningOf(response),
        timestamp: Date.now(),
        metadata: {
          agentName: context.agentName,
        },
      };
      this.conversationManager.addMessage(assistantMessage);

      const outputLimited = isOutputLimited(response);

      // Repeating the same request with the same runway reproduces a
      // reasoning-only truncation. Preserve that reasoning in a checkpoint,
      // reclaim space, and direct the model to act from work it already did.
      if (outputLimited) {
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Reasoning exhausted output budget; reclaiming context before retry');
        try {
          await context.reclaimContext();
        } catch (error) {
          logger.warn('[AGENT_RESPONSE] Output-limit reclamation failed; continuing with available context:', error);
          await context.ensureContextRoom();
        }
      } else {
        await context.ensureContextRoom();
      }

      // Add generic continuation prompt
      // PERSIST: false - Ephemeral, one-time continuation signal for incomplete response
      const continuationPrompt = outputLimited
        ? createOutputLimitReminder()
        : createEmptyResponseReminder();
      this.conversationManager.addMessage(continuationPrompt);

      // Check for interruption before requesting continuation
      const interruptMessage = this.checkForInterruption();
      if (interruptMessage !== null) {
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Agent interrupted before empty response continuation - stopping');
        return interruptMessage;
      }

      // Get continuation from LLM
      logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Requesting continuation after truly empty response...');
      const continuationResponse = await context.getLLMResponse();

      // Process continuation (mark as retry to prevent infinite loop)
      return await this.processLLMResponse(continuationResponse, context, true);
    }

    // GAP 4: Output-limited response with content but no tool calls.
    // The model was cut off at the output token limit while (most likely)
    // generating a tool call - the backend discards the incomplete call, so
    // what arrives is indistinguishable from a deliberate text-only answer
    // unless finishReason is consulted. Without this check the truncated
    // preamble ("Now the main loop...") is accepted as the final response and
    // the turn ends "completed" with the task half done. Record the partial
    // content, reclaim context so the retry has more output runway, and direct
    // the model to continue in smaller pieces.
    if (isOutputLimited(response) && toolCalls.length === 0 && content.trim() && !isRetry) {
      logger.debug('[CONTINUATION] Gap 4: Response truncated at output token limit with content but no tool calls - prodding model to continue');
      logger.debug('[AGENT_RESPONSE]', context.instanceId, `Output-limited response (finishReason=${response.finishReason}) - attempting continuation`);

      const assistantMessage: Message = {
        role: 'assistant',
        content,
        ...reasoningOf(response),
        timestamp: Date.now(),
        metadata: {
          agentName: context.agentName,
          outputLimited: true,
          finishReason: response.finishReason,
        },
      };
      this.conversationManager.addMessage(assistantMessage);

      // The same request with the same runway reproduces the truncation.
      // Reclaim context first so the retry gets a larger output budget.
      try {
        await context.reclaimContext();
      } catch (error) {
        logger.warn('[AGENT_RESPONSE] Output-limit reclamation failed; continuing with available context:', error);
        await context.ensureContextRoom();
      }

      // PERSIST: false - Ephemeral, one-time continuation signal after truncation
      this.conversationManager.addMessage(createOutputTruncatedReminder());

      const interruptMessage = this.checkForInterruption();
      if (interruptMessage !== null) {
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Agent interrupted before output-limit continuation - stopping');
        return interruptMessage;
      }

      logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Requesting continuation after output-limited response...');
      const continuationResponse = await context.getLLMResponse();

      // Process continuation (mark as retry to prevent infinite loop)
      return await this.processLLMResponse(continuationResponse, context, true);
    }

    if (toolCalls.length > 0) {
      // Check for interruption before processing tools
      const interruptMessage = this.checkForInterruption();
      if (interruptMessage !== null) {
        return interruptMessage;
      }
      // Reset validation counter on successful response with tool calls
      this.messageValidator.reset();
      // Response contains tool calls
      return await this.processToolResponse(response, toolCalls, context);
    } else {
      // Reset validation counter on successful text-only response
      this.messageValidator.reset();
      // Text-only response
      return await this.processTextResponse(response, context, isRetry);
    }
  }


  /**
   * Process a response that contains tool calls
   *
   * @param response - LLM response with tool calls
   * @param toolCalls - Parsed tool calls
   * @param context - Processing context
   * @returns Final response after tool execution and follow-up
   */
  async processToolResponse(
    response: LLMResponse,
    toolCalls: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: Record<string, any> };
    }>,
    context: ResponseContext
  ): Promise<string> {
    logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Processing tool response with', toolCalls.length, 'tool calls');

    // Add the model's native tool calls to history.
    const toolCallsForMessage = toolCalls.map(tc => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments,
      },
    }));

    // Build tool metadata for session persistence
    const tool_visibility: Record<string, boolean> = {};
    const tool_context: Record<string, ToolCallContext> = {};
    const serviceRegistry = await import('../services/ServiceRegistry.js').then(m => m.ServiceRegistry.getInstance());
    const toolManager = serviceRegistry.get('tool_manager');

    if (toolManager) {
      for (const tc of toolCalls) {
        const tool = (toolManager as any).getTool?.(tc.function.name);
        if (tool) {
          tool_visibility[tc.id] = tool.visibleInChat ?? true;
        }
      }
    }

    // Store context data in tool_context for each tool call
    // This enables reconstructing the tool call hierarchy and state on session resume
    for (const tc of toolCalls) {
      const context_data: ToolCallContext = {};

      // Store parentId if this is a nested/delegated call
      if (context.parentCallId) {
        context_data.parentId = context.parentCallId;
      }

      // Store thinking content and duration if available from LLM response
      if (response.thinking) {
        context_data.thinking = response.thinking;
        // thinkingDuration would be calculated if timing info is available
        // For now, we don't have this data in the response object
      }

      // Only add to tool_context if we have data to store
      if (Object.keys(context_data).length > 0) {
        tool_context[tc.id] = context_data;
      }
    }

    const assistantMessage: Message = {
      role: 'assistant',
      content: response.content || '',
      tool_calls: toolCallsForMessage,
      ...reasoningOf(response),
      timestamp: Date.now(),
      metadata: {
        ...(Object.keys(tool_visibility).length > 0 ? { tool_visibility } : {}),
        ...(Object.keys(tool_context).length > 0 ? { tool_context } : {}),
        agentName: context.agentName,
      },
    };
    this.conversationManager.addMessage(assistantMessage);

    // Emit event if there's text content to display in the UI
    // This allows the UI to interleave text blocks with tool calls chronologically
    if (assistantMessage.content && assistantMessage.content.trim()) {
      logger.debug('[RESPONSE_PROCESSOR]', 'Emitting ASSISTANT_MESSAGE_COMPLETE', assistantMessage.content.length, 'chars, parentId:', context.parentCallId || 'none');
      this.emitEvent({
        id: context.generateId(),
        type: ActivityEventType.ASSISTANT_MESSAGE_COMPLETE,
        timestamp: assistantMessage.timestamp,
        parentId: context.parentCallId,
        data: {
          message: assistantMessage,
          content: assistantMessage.content,
        },
      });
    } else {
      logger.debug('[RESPONSE_PROCESSOR]', 'Skipping ASSISTANT_MESSAGE_COMPLETE emit - content:', !!assistantMessage.content, 'trimmed:', !!assistantMessage.content?.trim());
    }

    // Auto-save after assistant message with tool calls
    context.autoSaveSession();

    logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Assistant message with tool calls added. Total messages:', this.conversationManager.getMessageCount());

    // Detect cycles BEFORE executing tools
    const cycles = context.detectCycles(toolCalls);
    if (cycles.size > 0) {
      logger.debug('[AGENT_CYCLE_DETECTION]', context.instanceId, `Detected ${cycles.size} potential cycles`);
    }

    // Execute the native tool calls via the orchestrator.
    logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Executing tool calls via orchestrator...');

    // Start tool execution and create abort controller
    context.startToolExecution();

    let toolResults: Array<{ success: boolean; [key: string]: any }> | undefined;

    try {
      // Execute tool calls and let any errors (including permission denied) propagate to Agent.ts
      toolResults = await context.executeToolCalls(toolCalls, cycles);
      logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Tool calls completed. Total messages now:', this.conversationManager.getMessageCount());
    } finally {
      // ALWAYS clear delegation context, even on error/interruption
      // This keeps permission-request attribution from referencing stale agents.
      // Pass the specific call IDs that just completed to avoid clearing concurrent delegations
      const completedCallIds = toolCalls.map(tc => tc.id);
      this.clearDelegationContexts(completedCallIds);
    }

    // Check if agent was interrupted during tool execution
    const interruptMessage1 = this.checkForInterruption();
    if (interruptMessage1 !== null) {
      logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Agent interrupted during tool execution - stopping follow-up');
      return interruptMessage1;
    }

    // Add tool calls to history for cycle detection (AFTER execution)
    // Pass results to enable search hit rate tracking
    context.recordToolCalls(toolCalls, toolResults);

    // Classify actual outcomes after recording them. A model may issue an
    // entire retry sequence in one response, so the prospective view cannot
    // see failures from sibling calls in that batch.
    const completedCycles = context.detectRecordedFailures(toolCalls);

    // Advisory cycle warnings are easy for a model to ignore. Once an invalid
    // operation has failed repeatedly, stop this response and route through
    // Agent's bounded recovery path. Successful calls remain untouched because
    // repeated stateful operations can be intentional.
    const repeatedFailure = toolCalls.find((toolCall, index) => {
      const cycle = completedCycles.get(toolCall.id);
      return (cycle?.issueType === 'exact_duplicate' || cycle?.issueType === 'repeated_failure')
        && !cycle.isValidRepeat
        && toolResults[index]?.success !== true
        && (cycle.metadata?.failureCount ?? 0)
          >= (cycle.metadata?.failureThreshold ?? Number.POSITIVE_INFINITY);
    });
    if (repeatedFailure) {
      const cycle = completedCycles.get(repeatedFailure.id)!;
      const failureCount = cycle.metadata?.failureCount ?? 0;
      context.interruptForToolLoop(
        `${repeatedFailure.function.name} failed repeatedly (${failureCount} attempts)`
      );
    }

    // Track required tool calls (legacy requiredToolCalls config)
    if (this.requiredToolTracker.hasRequiredTools()) {
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Checking ${toolCalls.length} tool calls for required tools`);
      toolCalls.forEach((tc, index) => {
        if (isApprovalDelay(toolResults?.[index]?.error_type)) return;
        logger.debug(`[REQUIRED_TOOLS_DEBUG] Tool executed: ${tc.function.name}`);
        if (this.requiredToolTracker.markCalled(tc.function.name)) {
          logger.debug(`[REQUIRED_TOOLS_DEBUG] ✓ Tracked required tool call: ${tc.function.name}`);
          logger.debug(`[REQUIRED_TOOLS_DEBUG] Called so far:`, this.requiredToolTracker.getCalledTools());
        }
      });
    }

    // Track requirements (new requirements system)
    if (this.requirementValidator.hasRequirements()) {
      logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'Recording tool call results for requirements');
      toolCalls.forEach((tc, index) => {
        const result = toolResults[index];
        if (isApprovalDelay(result?.error_type)) return;
        const success = result ? result.success === true : false;
        this.requirementValidator.recordToolCall(tc.function.name, success);
        logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, `Tool ${tc.function.name}: success=${success}`);
      });
    }

    // Clear current turn (for redundancy detection)
    context.clearCurrentTurn();

    // Check if agent was interrupted before requesting follow-up
    const interruptMessage2 = this.checkForInterruption();
    if (interruptMessage2 !== null) {
      logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Agent interrupted before follow-up LLM call - stopping');
      return interruptMessage2;
    }

    // A terminal run does not need another model decision. Its accepted
    // outcome is authoritative; preserve text already emitted with the tool
    // call, or publish the outcome when the model supplied only tool calls.
    const terminalResponse = context.getTerminalResponse?.();
    if (terminalResponse !== undefined) {
      if (response.content?.trim()) {
        context.cleanupEphemeralMessages();
        context.autoSaveSession();
        return response.content;
      }
      return this.recordTextResponse({ role: 'assistant', content: terminalResponse }, context);
    }

    // Get follow-up response from LLM
    logger.debug('[AGENT_CONTEXT]', context.instanceId, 'Getting follow-up response from LLM...');
    const followUpResponse = await context.getLLMResponse();

    // Recursively process the follow-up (it might contain more tool calls)
    return await this.processLLMResponse(followUpResponse, context);
  }

  /**
   * Process a text-only response (no tool calls)
   *
   * @param response - LLM response with text content
   * @param context - Processing context
   * @param isRetry - Whether this is a retry after empty response
   * @returns The text content
   */
  async processTextResponse(
    response: LLMResponse,
    context: ResponseContext,
    isRetry: boolean = false
  ): Promise<string> {
    // Validate that we have actual content
    const content = response.content || '';

    const decision = decideContinuation({
      missingRequiredTools: this.requiredToolTracker.hasRequiredTools() && !this.requiredToolTracker.areAllCalled(),
      unmetRequirements: this.requirementValidator.hasRequirements() && !this.requirementValidator.checkRequirements().met,
    });

    // Check if all required tool calls have been executed before allowing agent to exit
    // IMPORTANT: This check must happen BEFORE any fallback/retry logic to ensure required tools are always enforced
    if (this.requiredToolTracker.hasRequiredTools() && !this.interruptionManager.isInterrupted()) {
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Agent attempting to exit with text response`);
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Required tools:`, this.requiredToolTracker.getRequiredTools());
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Called tools:`, this.requiredToolTracker.getCalledTools());

      const result = this.requiredToolTracker.checkAndWarn();
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Missing tools:`, result.missingTools);

      if (result.shouldWarn && decision === 'required_tools') {
        // Send reminder to call required tools
        logger.debug(`[REQUIRED_TOOLS_DEBUG] ⚠ ISSUING WARNING ${result.warningCount} (subject to the owning turn continuation budget)`);
        logger.debug(`[REQUIRED_TOOLS_DEBUG] Sending reminder to call: ${result.missingTools.join(', ')}`);

        // Ensure context room before adding retry message
        await context.ensureContextRoom();

        const reminderMessage = this.requiredToolTracker.createWarningMessage(result.missingTools);
        this.requiredToolTracker.setWarningMessageIndex(this.conversationManager.getMessageCount()); // Track index before push
        this.conversationManager.addMessage(reminderMessage);

        // Check for interruption before requesting required tools
        const interruptMessage = this.checkForInterruption();
        if (interruptMessage !== null) {
          logger.debug('[AGENT_REQUIRED_TOOLS]', context.instanceId, 'Agent interrupted before required tools retry - stopping');
          return interruptMessage;
        }

        // Get new response from LLM
        logger.debug('[AGENT_REQUIRED_TOOLS]', context.instanceId, 'Requesting LLM to call required tools...');
        const retryResponse = await context.getLLMResponse();

        // Recursively process the response
        return await this.processLLMResponse(retryResponse, context);
      }

      // All required tools have been called
      if (this.requiredToolTracker.areAllCalled()) {
        logger.debug(`[REQUIRED_TOOLS_DEBUG] ✓ SUCCESS - All required tools have been called`);
        logger.debug('[AGENT_REQUIRED_TOOLS]', context.instanceId, 'All required tools have been called:', this.requiredToolTracker.getCalledTools());

        // Remove the warning message from history if it exists
        const warningIndex = this.requiredToolTracker.getWarningMessageIndex();
        if (warningIndex >= 0 && warningIndex < this.conversationManager.getMessageCount()) {
          const messages = this.conversationManager.getMessagesCopy();
          const warningMessage = messages[warningIndex];
          if (warningMessage && warningMessage.role === 'system' && warningMessage.content.includes('must call the following required tool')) {
            logger.debug(`[REQUIRED_TOOLS_DEBUG] Removing satisfied warning from conversation history at index ${warningIndex}`);
            messages.splice(warningIndex, 1);
            this.conversationManager.replaceActiveMessages(messages);
            this.requiredToolTracker.clearWarningMessageIndex();
          }
        }
      }
    }

    // Check requirements (new requirements system)
    if (this.requirementValidator.hasRequirements() && !this.interruptionManager.isInterrupted()) {
      logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'Checking requirements before agent exit');
      logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'Successful tool calls:', this.requirementValidator.getSuccessfulToolCalls());

      const { met } = this.requirementValidator.checkRequirements();

      if (!met && decision === 'requirements') {
        // Requirements not met - inject reminder and retry
        this.requirementValidator.incrementRetryCount();
        const retryCount = this.requirementValidator.getRetryCount();

        logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId,
          `Requirements not met. Injecting reminder (attempt ${retryCount}, subject to the owning turn continuation budget)`);

        // Ensure context room before adding retry message
        await context.ensureContextRoom();

        // PERSIST: false - Ephemeral: One-time requirement reminder
        // Cleaned up after turn since agent should meet requirements immediately
        const reminderMessage = createRequirementsNotMetReminder(
          this.requirementValidator.getReminderMessage()
        );
        this.conversationManager.addMessage(reminderMessage);
        context.autoSaveSession();

        // Check for interruption before retry
        const interruptMessage = this.checkForInterruption();
        if (interruptMessage !== null) {
          logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'Interrupted before requirements retry');
          return interruptMessage;
        }

        // Get new response from LLM
        logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'Requesting LLM to meet requirements...');
        const retryResponse = await context.getLLMResponse();

        // Recursively process the response
        return await this.processLLMResponse(retryResponse, context);
      } else {
        logger.debug('[REQUIREMENT_VALIDATOR]', context.instanceId, 'All requirements met');
      }
    }

    // Handle empty content - attempt continuation if appropriate
    if (!content.trim() && !isRetry) {
      // Check if previous message had tool calls (indicates we're in follow-up after tools)
      const lastMessage = this.conversationManager.getLastMessage();
      const isAfterToolExecution = lastMessage?.role === 'assistant' && lastMessage?.tool_calls && lastMessage.tool_calls.length > 0;

      if (isAfterToolExecution) {
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Empty response after tool execution - attempting continuation');
        logger.debug(`[AGENT_RESPONSE] Empty response after ${lastMessage.tool_calls?.length || 0} tool calls`);

        // PERSIST: false - Ephemeral: One-time prompt to respond after tool execution
        // Cleaned up after turn since tool execution context already in history
        const continuationPrompt = createEmptyAfterToolsReminder();
        this.conversationManager.addMessage(continuationPrompt);

        // Check for interruption before requesting continuation
        const interruptMessage = this.checkForInterruption();
        if (interruptMessage !== null) {
          logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Agent interrupted before empty after tools continuation - stopping');
          return interruptMessage;
        }

        // Get continuation from LLM
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Requesting continuation after empty response...');
        const retryResponse = await context.getLLMResponse();

        // Process retry (mark as retry to prevent infinite loop)
        return await this.processLLMResponse(retryResponse, context, true);
      } else {
        // Empty response but not after tool execution - just log debug
        logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Model returned empty content');
      }
    } else if (!content.trim() && isRetry) {
      // Still empty after continuation attempt - use fallback
      logger.debug('[AGENT_RESPONSE]', context.instanceId, 'Still empty after continuation attempt - using fallback message');
      const fallbackContent = context.isDelegatedAgent
        ? 'Task completed. Tool results are available in the conversation history.'
        : 'I apologize, but I encountered an issue generating a response.';

      const assistantMessage: Message = {
        role: 'assistant',
        content: fallbackContent,
        timestamp: Date.now(),
        metadata: {
          agentName: context.agentName,
        },
      };
      this.conversationManager.addMessage(assistantMessage);

      // Emit message complete event for UI to display text content
      if (assistantMessage.content && assistantMessage.content.trim()) {
        logger.debug('[RESPONSE_PROCESSOR]', 'Emitting ASSISTANT_MESSAGE_COMPLETE [text-only]', assistantMessage.content.length, 'chars, parentId:', context.parentCallId || 'none');
        this.emitEvent({
          id: context.generateId(),
          type: ActivityEventType.ASSISTANT_MESSAGE_COMPLETE,
          timestamp: assistantMessage.timestamp,
          parentId: context.parentCallId,
          data: {
            message: assistantMessage,
            content: assistantMessage.content,
          },
        });
      } else {
        logger.debug('[RESPONSE_PROCESSOR]', 'Skipping ASSISTANT_MESSAGE_COMPLETE emit [text-only] - content:', !!assistantMessage.content, 'trimmed:', !!assistantMessage.content?.trim());
      }

      // Clean up ephemeral messages BEFORE auto-save
      context.cleanupEphemeralMessages();

      context.autoSaveSession();

      return fallbackContent;
    }

    // Normal path - we have content and all required tools (if any) have been called
    const outputLimited = isOutputLimited(response);
    if (outputLimited) {
      // Reaching here truncated means the Gap 4 retry was already spent (or
      // tool calls were present). Accept the content, but record the
      // truncation so it is visible in session data and the debug dump.
      logger.warn('[AGENT_RESPONSE]', context.instanceId,
        `Accepting output-limited text response (finishReason=${response.finishReason}); the response may be incomplete`);
    }
    return this.recordTextResponse(response, context);
  }

  private recordTextResponse(response: LLMResponse, context: ResponseContext): string {
    const content = response.content || '';
    const outputLimited = isOutputLimited(response);
    const assistantMessage: Message = {
      role: 'assistant',
      content: content,
      ...response.thoughtTiming,
      timestamp: Date.now(),
      metadata: {
        // Models are not sent the reasoning of a finished answer again, so it is not in `thinking`.
        ...(response.thinking && { shownThinking: response.thinking }),
        agentName: context.agentName,
        ...(response.finishReason ? { finishReason: response.finishReason } : {}),
        ...(outputLimited ? { outputLimited: true } : {}),
      },
    };
    this.conversationManager.addMessage(assistantMessage);

    // Emit message complete event for UI to display text content
    // This allows the UI to interleave text blocks with tool calls chronologically
    if (assistantMessage.content && assistantMessage.content.trim()) {
      logger.debug('[RESPONSE_PROCESSOR]', 'Emitting ASSISTANT_MESSAGE_COMPLETE [normal]', assistantMessage.content.length, 'chars, parentId:', context.parentCallId || 'none');
      this.emitEvent({
        id: context.generateId(),
        type: ActivityEventType.ASSISTANT_MESSAGE_COMPLETE,
        timestamp: assistantMessage.timestamp,
        parentId: context.parentCallId,
        data: {
          message: assistantMessage,
          content: assistantMessage.content,
        },
      });
    } else {
      logger.debug('[RESPONSE_PROCESSOR]', 'Skipping ASSISTANT_MESSAGE_COMPLETE emit [normal] - content:', !!assistantMessage.content, 'trimmed:', !!assistantMessage.content?.trim());
    }

    // Clean up ephemeral messages BEFORE auto-save
    // This ensures ephemeral content doesn't persist in session files
    context.cleanupEphemeralMessages();

    // Auto-save after text response
    context.autoSaveSession();

    return content;
  }

  /**
   * Emit an activity event
   */
  private emitEvent(event: any): void {
    if (event.type === 'assistant_message_complete') {
      logger.debug('[RESPONSE_PROCESSOR]', 'Calling activityStream.emit for', event.type);
      logger.debug('[RESPONSE_PROCESSOR]', 'ActivityStream instance:', this.activityStream?.constructor?.name || 'unknown');
    }
    this.activityStream.emit(event);
  }

  /**
   * Clear delegation context for specific tool calls after parent processes tool results
   *
   * This method only clears delegations for the specific tool call IDs that just completed,
   * avoiding race conditions with concurrent delegations. If a callId doesn't exist in the
   * delegation manager, it's silently skipped (e.g., for non-delegation tools like Read, Write).
   *
   * @param completedCallIds - Array of tool call IDs that just finished execution
   */
  private clearDelegationContexts(completedCallIds: string[]): void {
    try {
      const registry = ServiceRegistry.getInstance();
      const toolManager = registry.get('tool_manager');
      const delegationManager = toolManager?.getDelegationContextManager();

      if (!delegationManager) {
        return;
      }

      // Clear only the specific delegations that just completed
      // This prevents race conditions with concurrent delegations (e.g., Main → agent-1 + agent-2)
      let clearedCount = 0;
      for (const callId of completedCallIds) {
        // Check if this callId has a delegation context (not all tools register delegations)
        if (delegationManager.has(callId)) {
          delegationManager.clear(callId);
          logger.debug(`[RESPONSE_PROCESSOR] Cleared delegation: callId=${callId}`);
          clearedCount++;
        }
      }

      if (clearedCount > 0) {
        logger.debug(`[RESPONSE_PROCESSOR] Cleared ${clearedCount} delegation(s) for completed tool calls`);
      }
    } catch (error) {
      logger.warn(`[RESPONSE_PROCESSOR] Error clearing delegations: ${error}`);
    }
  }

  /**
   * Check for interruption and return appropriate message
   *
   * @returns Interruption message string if interrupted, null otherwise
   */
  private checkForInterruption(): string | null {
    if (this.interruptionManager.isInterrupted()) {
      // Only a user cancellation produces the user-facing interruption message.
      if (this.interruptionManager.getCause()?.kind === 'user_cancel') {
        this.interruptionManager.markRequestAsInterrupted();
        return PERMISSION_MESSAGES.USER_FACING_INTERRUPTION;
      }
      // Interjections and internal recovery are owned by Agent.ts.
      return '';
    }
    return null;
  }
}
