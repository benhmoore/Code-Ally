import { CANCEL_APPROVAL, cancelApprovalDefinition } from './ApprovalQueue.js';
import { VisionInspector } from './VisionInspector.js';
import { attachDeferredResults } from './deferredResults.js';
import { withoutRoutedImages } from '../llm/messageImages.js';
import { isActualUserMessage } from '../utils/messagePersistence.js';
import { isMarkRecord, markRecord, marksOf } from '../utils/conversationMarks.js';
import { isSubmittedPrompt, withSubmittedContent } from '../services/conversationBounds.js';
import { resetUserReferencedPaths } from '../security/UserReferencedPaths.js';
import { agentArrival } from '../services/BackgroundAgentManager.js';
import { isApprovalDelay } from '../utils/toolStatus.js';
import { route, slotEffort, withoutRoute } from '../config/modelConnections.js';
import type { ThoroughnessLevel } from '../config/thoroughness.js';
import { SessionRuntime } from '../services/SessionRuntime.js';
import { createHash } from 'node:crypto';
import { decideContinuation } from './ContinuationPolicy.js';
import { ConversationInputQueue } from '../services/ConversationInputQueue.js';
import { ConversationViewStore } from '../services/ConversationViewStore.js';
import { reconstructToolCallsFromMessages } from '../services/conversationTools.js';
/**
 * Agent - Main orchestrator for LLM conversation and tool execution
 *
 * Core responsibilities:
 * - Manages conversation message history
 * - Sends messages to LLM with function definitions
 * - Parses tool calls from LLM responses
 * - Orchestrates tool execution (via ToolOrchestrator)
 * - Emits events via ActivityStream for UI updates
 * - Handles follow-up responses after tool execution
 *
 * Based on Python implementation patterns adapted for TypeScript/async.
 */

import { samplingFromConfig } from '../llm/createModelClient.js';
import {
  ModelClient,
  LLMResponse,
  type ModelRequestPreview,
  type SendOptions,
} from '../llm/ModelClient.js';
import { ToolManager } from '../tools/ToolManager.js';
import { ConversationOperationQueue } from './ConversationOperationQueue.js';
import { requestOutputLimit, toolSchemaBudget } from './context/ContextBudget.js';
import { deferredToolCatalogueMessage, type DeferredToolInfo } from '../tools/ToolExposurePolicy.js';
import { DURABLE_OBJECTIVE_TOOLS, selectRuntimeToolSurface, needsTemporalContext } from '../tools/runtimeToolSelection.js';
import { PLAN_MODE_TOOLS, ToolSurfaceStabilizer, earlySurfaceTools } from '../tools/ToolSurfaceStabilizer.js';
import { resolvePromptStabilityMode } from '../config/promptStability.js';
import { SystemPromptLatch } from '../prompts/SystemPromptLatch.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ThinkingClock } from '../services/ThinkingClock.js';
import { RepositoryTracker } from '../services/RepositoryTracker.js';
import { WorkingFileTracker } from '../services/WorkingFileTracker.js';
import { ServiceRegistry, type ScopedServiceRegistryProxy } from '../services/ServiceRegistry.js';
import { ToolOrchestrator } from './ToolOrchestrator.js';
import { TokenManager } from './TokenManager.js';
import {
  InterruptionManager,
  isRecoverableInterruption,
  type RecoverableInterruptionCause,
  type UserInterruptionCause,
} from './InterruptionManager.js';
import { ActivityMonitor } from './ActivityMonitor.js';
import { RequiredToolTracker } from './RequiredToolTracker.js';
import { RequirementValidator } from './RequirementTracker.js';
import { MessageValidator } from './MessageValidator.js';
import { ConversationManager } from './ConversationManager.js';
import { TurnManager } from './TurnManager.js';
import { CheckpointTracker } from './CheckpointTracker.js';
import { PromptCacheKeeper } from './PromptCacheKeeper.js';
import { ToolResultManager } from '../services/ToolResultManager.js';
import { ConfigManager } from '../services/ConfigManager.js';
import { PermissionManager } from '../security/PermissionManager.js';
import type { WriteScope } from '../security/WriteScope.js';
import { policyFromToolList } from '../security/RunAuthorizationPolicy.js';
import { permissionTask } from '../security/permissionTask.js';
import { isPermissionDeniedError } from '../security/PathSecurity.js';
import { ResponseProcessor, ResponseContext } from './ResponseProcessor.js';
import { SessionPersistence } from './SessionPersistence.js';
import { ConversationCompactor, type AppliedCompactionResult, type CompactionOptions } from './ConversationCompactor.js';
import { AgentLifecycleHandler } from './AgentLifecycleHandler.js';
import { LoopDetector } from './LoopDetector.js';
import { FocusScope } from './FocusScope.js';
import { AgentInvocationState } from './AgentInvocationState.js';
import { LoopInfo } from './types/loopDetection.js';
import {
  CharacterRepetitionPattern,
  PhraseRepetitionPattern,
  SentenceRepetitionPattern,
} from './patterns/loopPatterns.js';
import { Message, ActivityEventType, Config, type ConversationArrival, type ConversationMark, type FunctionDefinition, type MessageMetadata, type StartedWork, type TaskEnd } from '../types/index.js';
import { generateMessageId } from '../utils/id.js';
import { logger } from '../services/Logger.js';
import { describeError, formatError } from '../utils/errorUtils.js';
import { redactSensitiveText } from '../utils/redaction.js';
import { POLLING_INTERVALS, TEXT_LIMITS, PERMISSION_MESSAGES, PERMISSION_DENIED_TOOL_RESULT, AGENT_CONFIG, ID_GENERATION, TOKEN_MANAGEMENT, THINKING_LOOP_DETECTOR, RESPONSE_LOOP_DETECTOR } from '../config/constants.js';
import {
  createInterruptionReminder,
  createActivityTimeoutContinuationReminder,
  createThinkingLoopContinuationReminder,
  createResponseLoopContinuationReminder,
  createToolLoopContinuationReminder,
  createSystemReminder,
  createActiveObjectiveReminder,
} from '../utils/messageUtils.js';
import { CONTEXT_THRESHOLDS, TOOL_NAMES } from '../config/toolDefaults.js';
import { STRUCTURED_OUTPUT_TOOL } from '../tools/StructuredOutputTool.js';
import { TurnController, type TurnSnapshot } from './TurnController.js';

/**
 * Minimal interface for parent agent references
 *
 * Keeps delegation identity and depth without coupling independent execution
 * lifecycles or activity watchdogs.
 */
export interface IParentAgent {
  /** Unique instance identifier for debugging */
  readonly instanceId: string;
  /** Get the agent's nesting depth (optional, for debugging) */
  getAgentDepth?(): number;
}

/**
 * Execution context for agent invocations
 *
 * Separates per-invocation context from agent identity (AgentConfig).
 * Passed fresh to each sendMessage() call to prevent stale state in pooled agents.
 *
 * @property parentCallId - Parent tool call ID for event nesting (undefined for root agent)
 * @property maxDuration - Maximum duration in minutes for this invocation
 * @property thoroughness - Thoroughness level: 'quick' | 'medium' | 'very thorough' | 'uncapped'
 */
export interface AgentMessageSource {
  messageId: string;
  sender: string;
  /** What the conversation says of it. */
  arrival?: ConversationArrival;
  /** False once the recipient knows it already. */
  isCurrent?: () => boolean;
  /** It tells of what the user did themselves, so it is there for the next turn and begins none. */
  forNextTurn?: boolean;
}

interface WaitingMail { text: string; source: AgentMessageSource; settle: (read: boolean) => void }

/** Message metadata of something that came without the user. */
const provenance = ({ messageId, sender, arrival }: AgentMessageSource): MessageMetadata =>
  ({ agentMessage: { messageId, sender }, source: 'agent', ...(arrival && { marks: [arrival] }) });

const agentTurn = (content: string, source: AgentMessageSource): Message =>
  ({ role: 'user', content, timestamp: Date.now(), metadata: provenance(source) });

export interface AgentExecutionContext {
  agentMessage?: AgentMessageSource;
  /** The turn is about work that has ended, and not a prompt. */
  taskWake?: readonly ConversationArrival[];
  onMessageAdmitted?: () => void;
  /** What the user typed, which the conversation shows, where the message says more than that. */
  submittedContent?: string;
  /** Tools this turn can use without asking. */
  allowedTools?: readonly string[];
  /** Add to the conversation what the message refers to, once it is recorded and before the model reads it. */
  attach?: () => Promise<void>;
  parentCallId?: string;
  maxDuration?: number;
  thoroughness?: ThoroughnessLevel;
}

const MODEL_TEXT_STREAM_COMPLETION_EVENTS = [
  ActivityEventType.TOOL_CALL_START,
  ActivityEventType.ASSISTANT_MESSAGE_COMPLETE,
  ActivityEventType.ASSISTANT_MESSAGE_DISCARDED,
  ActivityEventType.AGENT_END,
] as const;

const THINKING_TEXT_STREAM_RESET_EVENTS = [
  ActivityEventType.MODEL_STREAM_RESET,
  ActivityEventType.THOUGHT_COMPLETE,
  ...MODEL_TEXT_STREAM_COMPLETION_EVENTS,
] as const;

const RESPONSE_TEXT_STREAM_RESET_EVENTS = [
  ActivityEventType.MODEL_STREAM_RESET,
  ...MODEL_TEXT_STREAM_COMPLETION_EVENTS,
] as const;

export interface AgentConfig {
  /** Whether this is a delegated agent */
  isDelegatedAgent?: boolean;
  /** Explicit list of allowed tools for this agent (if specified, ONLY these tools are available) */
  allowedTools?: string[];
  /** Enable verbose logging */
  verbose?: boolean;
  /** Base agent prompt for delegated agents (dynamic regeneration in sendMessage) */
  baseAgentPrompt?: string;
  /** Task prompt for delegated agents (for regeneration) */
  taskPrompt?: string;
  /** Application configuration */
  config: Config;
  /** Parent agent instance (for activity monitor pause/resume) */
  parentAgent?: IParentAgent;
  /** Required tool calls that must be executed before agent can exit */
  requiredToolCalls?: string[];
  /** Agent requirements specification (new requirements system) */
  requirements?: import('./RequirementTracker.js').AgentRequirements;
  /** Internal: Unique key for pool matching */
  _poolKey?: string;
  /** Directory to restrict this agent's file operations to (optional) */
  focusDirectory?: string;
  /** Files to exclude from agent access (absolute paths) */
  excludeFiles?: string[];
  /** The only files and folders this delegated agent may edit. */
  writeScope?: WriteScope;
  /** Initial messages to add to agent's conversation history (optional) */
  initialMessages?: Message[];
  /** Agent type identifier (e.g., 'ally', 'agent', 'sessions') */
  agentType?: string;
  /** Nesting depth (0=root, 1=delegated agent) */
  agentDepth?: number;
  /** Internal: Scoped registry for this agent (shadows global for 'agent' key to prevent race conditions) */
  _scopedRegistry?: ScopedServiceRegistryProxy;
  /** Composition-owned resources outlive an individual root-agent replacement. */
  _resourceOwnership?: { modelClient: 'owned' | 'borrowed'; activityStream: 'owned' | 'borrowed' };
  /** Internal: this agent runs on a model chosen for its task and ignores primary-model changes. */
  _pinnedModel?: boolean;
  /** Internal: this root agent is executing an unattended scheduled task. */
  isScheduledRun?: boolean;
  /** Internal: this root agent is executing a single noninteractive request. */
  isOnceMode?: boolean;
  /** Internal: scheduled task id for unattended scheduled task runs. */
  scheduledTaskId?: string;
}

/**
 * Agent orchestrates the entire conversation flow
 */
export class Agent {
  private modelClient: ModelClient;
  private toolManager: ToolManager;
  private activityStream: ActivityStream;
  private readonly conversationView: ConversationViewStore;
  private sessionRuntime?: SessionRuntime;
  private inputQueue = new ConversationInputQueue(() => this.isProcessing());
  private toolOrchestrator: ToolOrchestrator;
  private config: AgentConfig;
  private readonly vision = new VisionInspector();
  private readonly appConfig: Config; // Unwrapped application config for cleaner access

  // Agent name from agentType in config
  private agentName?: string;

  // Per-invocation state (request flags, recovery attempts, cleanup queue).
  // Single source of truth for what must be wiped when a pooled agent is reused.
  private readonly invocationState = new AgentInvocationState();

  // Interruption management - delegated to InterruptionManager
  private interruptionManager: InterruptionManager;

  // Parent agent reference (for activity monitor pause/resume)
  private parentAgent: IParentAgent | null = null;

  // Context tracking (isolated per agent)
  private tokenManager: TokenManager;
  private toolResultManager: ToolResultManager; // ToolResultManager instance

  // Agent instance ID for debugging. Public because IParentAgent exposes it:
  // an Agent handed to a sub-agent as its parent must satisfy that interface.
  readonly instanceId: string;

  // Agent depth tracking (0=root, 1=delegated agent)
  private readonly agentDepth: number;


  // Scoped registry for this agent (prevents race conditions in parallel execution)
  private readonly scopedRegistry?: ScopedServiceRegistryProxy;

  // Activity monitoring - detects agents stuck generating tokens without tool calls
  private activityMonitor: ActivityMonitor;

  // Unified loop detection - detects repetitive patterns and tool call cycles
  private loopDetector: LoopDetector;

  // Required tool calls tracking - delegated to RequiredToolTracker
  private requiredToolTracker: RequiredToolTracker;

  // Requirement validation - delegated to RequirementValidator
  private requirementValidator: RequirementValidator;

  // Message validation - delegated to MessageValidator
  private messageValidator: MessageValidator;

  // Conversation management - delegated to ConversationManager
  private conversationManager: ConversationManager;

  // Turn management - delegated to TurnManager
  private turnManager: TurnManager;

  // Response processing - delegated to ResponseProcessor
  private responseProcessor: ResponseProcessor;

  // Session persistence - delegated to SessionPersistence
  private sessionPersistence: SessionPersistence;

  // Transactional context checkpointing
  private agentCompactor: ConversationCompactor;

  // Lifecycle handling - idle coordinator, auto-cleanup
  private lifecycleHandler: AgentLifecycleHandler;
  private ownsModelClient: boolean;
  private ownsActivityStream: boolean;

  // Stream-progress subscriptions feeding the activity watchdog
  private streamProgressUnsubscribes: Array<() => void> = [];

  private readonly turnController = new TurnController({
    maxModelCalls: AGENT_CONFIG.MAX_LLM_ROUNDTRIPS_PER_TURN,
    maxCallsWithoutProgress: AGENT_CONFIG.MAX_MODEL_CALLS_WITHOUT_PROGRESS,
    maxToolCalls: AGENT_CONFIG.MAX_TOOL_CALLS_PER_TURN,
  });
  private activeExecutionContext: AgentExecutionContext = {};
  /** Synchronous, whole-turn admission guard; broader than an in-flight model request. */
  private turnAdmissionActive = false;
  /** Set when a hook refuses a prompt before its turn begins. */
  private promptBlockReason: string | undefined;
  private turnCompletion: Promise<void> = Promise.resolve();
  private readonly conversationOperations = new ConversationOperationQueue();
  private closing = false;
  private cleanupPromise?: Promise<void>;
  private nativeCompactionPending = false;
  /** Messages for the turn in progress, until its next step. */
  private readonly mail: WaitingMail[] = [];
  private lastRequestFunctions: FunctionDefinition[] = [];
  /** Advertisement of tools whose schemas were withheld from the last request. */
  private deferredTools: readonly DeferredToolInfo[] = [];
  /** Text of the reply being streamed, as the user has seen it so far. */
  private streamedReply = '';
  /** When the reply being generated was reasoned about, as the conversation shows it. */
  private thoughtTiming: LLMResponse['thoughtTiming'];
  private repliedAt: LLMResponse['repliedAt'];
  private readonly toolSurfaceStabilizer = new ToolSurfaceStabilizer();
  private readonly systemPromptLatch = new SystemPromptLatch();
  private readonly repositoryTracker = new RepositoryTracker();
  private readonly workingFiles = new WorkingFileTracker(
    () => ServiceRegistry.getInstance().get('session_manager')?.getCurrentSession() ?? null);
  private lastRequestPreview: ModelRequestPreview | null = null;

  // Checkpoint reminder tracking - monitors tool calls to inject progress reminders
  private checkpointTracker: CheckpointTracker;
  // Refreshes the provider prompt cache across idle gaps (no-op without a declared TTL)
  private promptCacheKeeper: PromptCacheKeeper;

  // Focus management - scoped acquire/release of the process-global focus state
  private readonly focusScope: FocusScope;
  private focusReady: Promise<void> | null = null;

  constructor(
    modelClient: ModelClient,
    toolManager: ToolManager,
    activityStream: ActivityStream,
    config: AgentConfig,
    configManager?: ConfigManager,
    permissionManager?: PermissionManager
  ) {
    this.modelClient = modelClient;
    this.toolManager = toolManager;
    this.activityStream = activityStream;
    this.config = config;
    this.appConfig = config.config; // Unwrap application config once

    // Store agent name from agentType in config
    this.agentName = config.agentType;

    // Store agent depth from config (default to 0 if undefined)
    this.agentDepth = config.agentDepth ?? 0;


    // Store scoped registry from config (for parallel execution safety)
    this.scopedRegistry = config._scopedRegistry;
    this.ownsModelClient = config._resourceOwnership?.modelClient
      ? config._resourceOwnership.modelClient === 'owned' : !config.isDelegatedAgent;
    this.ownsActivityStream = config._resourceOwnership?.activityStream
      ? config._resourceOwnership.activityStream === 'owned'
      : !config.isDelegatedAgent || activityStream.getParentId?.() !== undefined;

    // Generate unique instance ID for debugging: agent-{timestamp}-{7-char-random} (base-36, skip '0.' prefix)
    this.instanceId = `agent-${Date.now()}-${Math.random().toString(ID_GENERATION.RANDOM_STRING_RADIX).substring(ID_GENERATION.RANDOM_STRING_SUBSTRING_START, ID_GENERATION.RANDOM_STRING_SUBSTRING_START + ID_GENERATION.RANDOM_STRING_LENGTH_SHORT)}`;
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Created - isDelegated:', config.isDelegatedAgent || false, 'depth:', this.agentDepth, 'scopedRegistry:', this.scopedRegistry ? 'yes' : 'no');

    // Initialize parent agent reference from config during construction (eager initialization)
    // This is set directly from the config parameter when the agent is created by AgentTool,
    // ensuring proper activity monitor pause/resume coordination between parent and child agents
    this.parentAgent = config.parentAgent ?? null;

    // Validation: warn if delegated agent doesn't have parent
    if (config.isDelegatedAgent && !this.parentAgent) {
      logger.warn('[AGENT_CONTEXT]', this.instanceId, 'Delegated agent created without parent agent - activity monitoring will not pause parent');
    }

    // Create conversation manager
    this.conversationManager = new ConversationManager({
      instanceId: this.instanceId,
      initialMessages: [], // Will add system prompt and initial messages below
    });
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'ConversationManager created');
    this.conversationView = new ConversationViewStore(
      activityStream,
      () => this.conversationManager.getTranscript(),
      messages => reconstructToolCallsFromMessages(messages, { get: () => this.toolManager },
        id => ServiceRegistry.getInstance().get('background_task_registry')?.get(id)),
      this.instanceId,
    );
    this.promptCacheKeeper = new PromptCacheKeeper({
      modelClient: () => this.modelClient,
      keepAliveMinutes: () => this.appConfig.prompt_cache_keepalive_minutes,
      activityStream: () => this.activityStream,
    });
    this.conversationManager.setTranscriptReplacedObserver(() => {
      this.promptCacheKeeper.disarm(); // clear/rewind/restore: the cached prefix is gone
      // The paths a user names are open to every agent, but only the conversation with the user decides which they are.
      if (this.agentDepth === 0) {
        resetUserReferencedPaths(this.conversationManager.getTranscript().filter(isSubmittedPrompt).map(message => withSubmittedContent(message).content));
      }
      this.conversationView.refresh(true);
    });

    // Create turn manager
    this.turnManager = new TurnManager({
      instanceId: this.instanceId,
    });

    // Initialize turn start time for delegated agents
    if (config.isDelegatedAgent) {
      this.turnManager.startTurn();
    }

    // Create interruption manager
    this.interruptionManager = new InterruptionManager();
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'InterruptionManager created');

    // Create checkpoint tracker
    this.checkpointTracker = new CheckpointTracker(this.instanceId);

    // Create required tool tracker
    this.requiredToolTracker = new RequiredToolTracker(this.instanceId);
    if (config.requiredToolCalls && config.requiredToolCalls.length > 0) {
      this.requiredToolTracker.setRequired(config.requiredToolCalls);
      logger.debug(`[REQUIRED_TOOLS_DEBUG] Agent ${this.instanceId} configured with required tools:`, config.requiredToolCalls);
    }

    // Create requirement validator
    this.requirementValidator = new RequirementValidator(this.instanceId);
    if (config.requirements) {
      this.requirementValidator.setRequirements(config.requirements);
      logger.debug('[REQUIREMENT_VALIDATOR]', this.instanceId, 'Agent configured with requirements:', config.requirements);
    }

    // Create message validator
    this.messageValidator = new MessageValidator({
      instanceId: this.instanceId,
    });

    // Create response processor
    this.responseProcessor = new ResponseProcessor(
      this.messageValidator,
      this.activityStream,
      this.interruptionManager,
      this.conversationManager,
      this.requiredToolTracker,
      this.requirementValidator
    );

    // Create session persistence handler
    this.sessionPersistence = new SessionPersistence(
      this.conversationManager,
      this.instanceId,
      this.agentDepth
    );

    // Detect stalled orchestration outside model requests. Model transport owns
    // request progress, retries, cancellation, and its total time budget.
    const activityTimeoutMs = this.appConfig.tool_call_activity_timeout * 1000;
    this.activityMonitor = new ActivityMonitor({
      timeoutMs: activityTimeoutMs,
      checkIntervalMs: POLLING_INTERVALS.AGENT_WATCHDOG,
      enabled: activityTimeoutMs > 0,
      instanceId: this.instanceId,
      onTimeout: (elapsedMs: number) => {
        this.handleActivityTimeout(elapsedMs);
      },
    });

    if (activityTimeoutMs > 0) {
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Activity monitor enabled:', activityTimeoutMs, 'ms');
    }

    // Streamed tokens count as progress. Subscribing to this agent's own stream
    // (the one handed to ModelClient.send) keeps the signal scoped: a delegated
    // agent emits on its own scoped stream, so it can never mask a stalled parent.
    for (const eventType of [ActivityEventType.ASSISTANT_CHUNK, ActivityEventType.THOUGHT_CHUNK] as const) {
      this.streamProgressUnsubscribes.push(
        this.activityStream.subscribe(eventType, (event) => {
          // Synthetic status events (e.g. the "Thinking..." indicator emitted
          // before a request) carry no chunk; only real model output counts.
          const chunk = event.data?.chunk;
          if (typeof chunk === 'string' && chunk.length > 0) {
            this.activityMonitor.recordStreamProgress();
          }
        })
      );
    }

    // Create unified loop detector
    this.loopDetector = new LoopDetector({
      instanceId: this.instanceId,
      thinkingLoopConfig: {
        eventType: ActivityEventType.THOUGHT_CHUNK,
        resetEventTypes: THINKING_TEXT_STREAM_RESET_EVENTS,
        patterns: [
          new CharacterRepetitionPattern(),
          new PhraseRepetitionPattern(),
          new SentenceRepetitionPattern(),
        ],
        warmupPeriodMs: THINKING_LOOP_DETECTOR.WARMUP_PERIOD_MS,
        checkIntervalMs: THINKING_LOOP_DETECTOR.CHECK_INTERVAL_MS,
        onLoopDetected: (info) => this.handleThinkingLoop(info),
      },
      responseLoopConfig: {
        eventType: ActivityEventType.ASSISTANT_CHUNK,
        resetEventTypes: RESPONSE_TEXT_STREAM_RESET_EVENTS,
        patterns: [
          new CharacterRepetitionPattern(),
          new PhraseRepetitionPattern(),
          new SentenceRepetitionPattern(),
        ],
        warmupPeriodMs: RESPONSE_LOOP_DETECTOR.WARMUP_PERIOD_MS,
        checkIntervalMs: RESPONSE_LOOP_DETECTOR.CHECK_INTERVAL_MS,
        onLoopDetected: (info) => this.handleResponseLoop(info),
      },
      maxToolHistory: AGENT_CONFIG.MAX_TOOL_HISTORY,
      cycleThreshold: AGENT_CONFIG.CYCLE_THRESHOLD,
    }, this.activityStream);
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'LoopDetector created');

    // Create agent's own TokenManager for isolated context tracking
    this.tokenManager = new TokenManager(this.appConfig.context_size,
      message => this.modelClient.getReplayedReasoningText?.(message));
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'TokenManager created with context size:', this.appConfig.context_size);

    // Registered here, once both collaborators exist, so every append — however
    // it reaches the conversation — carries its bookkeeping with it.
    this.conversationManager.setMessageAddedObserver(message => this.onMessageAdded(message));

    // Create agent's own ToolResultManager using agent's TokenManager
    this.toolResultManager = new ToolResultManager(
      this.tokenManager,
      configManager, // Optional: uses defaults if not provided
      toolManager
    );

    // Wire tool result persistence for saving large outputs to disk
    const toolResultPersistence = ServiceRegistry.getInstance().get('tool_result_persistence');
    if (toolResultPersistence) {
      this.toolResultManager.setPersistence(toolResultPersistence);
    }

    // Create the transactional context checkpoint coordinator.
    this.agentCompactor = new ConversationCompactor(
      modelClient,
      this.conversationManager,
      this.tokenManager,
      activityStream,
      (messages, checkpoint) => this.sessionPersistence.commitCheckpoint(messages, checkpoint),
      (toolName) => this.toolManager.getTool(toolName)?.argumentCompaction,
    );

    // Create tool orchestrator
    this.toolOrchestrator = new ToolOrchestrator(
      toolManager,
      activityStream,
      this,
      config,
      this.toolResultManager,
      permissionManager
    );

    // Create lifecycle handler for peripheral concerns
    this.lifecycleHandler = new AgentLifecycleHandler(this.instanceId, !this.config.isDelegatedAgent);

    // Focus is a process-global resource borrowed for this agent's lifetime.
    // The manager is resolved lazily: it may be registered after construction.
    this.focusScope = new FocusScope({
      resolveTarget: () => ServiceRegistry.getInstance().get('focus_manager'),
      label: this.instanceId,
    });

    // Setup focus if focusDirectory is provided
    if (config.focusDirectory) {
      // Store the promise so tool execution can wait for focus to be ready
      this.focusReady = this.focusScope.acquire(config.focusDirectory, this.config.excludeFiles).catch(error => {
        logger.warn('[AGENT_FOCUS]', this.instanceId, 'Async focus setup failed:', error);
      });
    }

    // System prompt is generated dynamically in sendMessage() with current context (todos, token usage, etc.)
    // This ensures resumed sessions and pooled agents always have proper system prompts

    // Add initial messages if provided (e.g., context files for agents)
    if (config.initialMessages && config.initialMessages.length > 0) {
      this.conversationManager.addMessages(config.initialMessages);
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Added', config.initialMessages.length, 'initial messages');

      // Update token count after adding initial messages
      this.tokenManager.updateTokenCount(this.conversationManager.getMessages());
      const contextUsage = this.tokenManager.getContextUsagePercentage();
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Context usage after initial messages:', contextUsage + '%');
    }
  }

  /**
   * Get the unique instance identifier for this agent
   */
  public getInstanceId(): string {
    return this.instanceId;
  }

  public getWriteScope(): WriteScope | undefined {
    return this.config.writeScope;
  }

  /** The user reverted edits to these files; the next change notice says so. */
  public noteUndoneFiles(filePaths: readonly string[]): void {
    this.workingFiles.noteUndone(filePaths);
  }

  public observeFiles(filePaths: readonly string[]): Promise<void> {
    return this.workingFiles.observe(filePaths);
  }

  /**
   * Get the current context usage as a percentage (0-100)
   * Used by delegation tools to report context usage in AGENT_END events.
   */
  public getContextUsagePercentage(): number {
    return this.tokenManager.getContextUsagePercentage();
  }

  /**
   * Count the tool calls this agent has made across its conversation.
   *
   * Used by delegation tools to report a tool-use count in AGENT_END so the main
   * conversation can render a "Done (N tool uses)" summary without ingesting the
   * sub-agent's individual (now stream-isolated) tool calls.
   */
  public getToolUseCount(): number {
    return this.conversationManager.getMessages().reduce(
      (sum, msg) => sum + (msg.role === 'assistant' && msg.tool_calls ? msg.tool_calls.length : 0),
      0
    );
  }

  /**
   * Get the model client (used by CommandHandler for /compact)
   */
  getModelClient(): ModelClient {
    return this.modelClient;
  }

  /**
   * Get the token manager (used by cli.ts for ServiceRegistry)
   */
  getTokenManager(): TokenManager {
    return this.tokenManager;
  }

  /** Tool capability set owned by this Agent (including delegated filters). */
  getToolManager(): ToolManager {
    return this.toolManager;
  }

  /** Guard live transport changes and provider-native replay identity. */
  getModelIdentityChangeBlock(next: { provider?: Config['provider']; model?: string | null; endpoint?: string }): string | null {
    if (this.config._pinnedModel) return null;
    const providerChanged = next.provider !== undefined
      && next.provider !== (this.appConfig.provider ?? 'ollama');
    const modelChanged = next.model !== undefined
      && next.model !== (this.appConfig.model ?? this.modelClient.modelName);
    const endpointChanged = next.endpoint !== undefined && next.endpoint !== this.modelClient.endpoint;
    if (!providerChanged && !modelChanged && !endpointChanged) return null;
    if (this.isProcessing()) return 'Wait for the current turn to finish before changing provider, endpoint, or model.';
    if (this.conversationManager.getProviderState().kind === 'chat') return null;
    return 'This conversation has provider-native state tied to its current connection. Start a new session or rewind before switching provider, endpoint, or model.';
  }

  /**
   * Apply runtime configuration updates to this agent.
   *
   * Agents receive a copied config at construction, so config changes must be
   * pushed into live agents explicitly for context accounting and thresholds to
   * reflect /config updates without restarting.
   */
  applyConfigUpdates(updates: Partial<Config>): void {
    if (this.config._pinnedModel) updates = withoutRoute(updates);
    Object.assign(this.appConfig, updates);

    const modelClient = this.modelClient as any;

    if ('model_connections' in updates) modelClient.setRoute?.(route(this.appConfig, 'ally'));
    if ('model' in updates) modelClient.setModelName?.(updates.model ?? '');
    if (updates.provider !== undefined) modelClient.setProvider?.(updates.provider);
    if (Object.prototype.hasOwnProperty.call(updates, 'api_key')) modelClient.setApiKey?.(updates.api_key);

    if (typeof updates.endpoint === 'string' && typeof modelClient.setEndpoint === 'function') {
      modelClient.setEndpoint(updates.endpoint);
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'temperature') && typeof modelClient.setTemperature === 'function') {
      modelClient.setTemperature(updates.temperature);
    }
    if (['top_p', 'top_k', 'min_p', 'repeat_penalty', 'stop'].some(key => Object.prototype.hasOwnProperty.call(updates, key))) {
      modelClient.setSampling?.(samplingFromConfig(this.appConfig));
    }
    if (updates.max_tokens !== undefined) modelClient.setMaxTokens?.(updates.max_tokens);
    if (['reasoning_effort', 'model_efforts', 'model', 'model_connections'].some(key => key in updates))
      modelClient.setReasoningEffort?.(slotEffort(this.appConfig, 'ally'));
    if (typeof updates.context_size === 'number') {
      this.tokenManager.setContextSize(updates.context_size);
      this.tokenManager.updateTokenCount(this.conversationManager.getMessages());

      if (typeof modelClient.setContextSize === 'function') {
        modelClient.setContextSize(updates.context_size);
      }
    }
    if (typeof updates.tool_result_max_context_percent === 'number' || typeof updates.tool_result_min_tokens === 'number') {
      this.toolResultManager.setLimits({
        maxContextPercent: updates.tool_result_max_context_percent,
        minTokens: updates.tool_result_min_tokens,
      });
    }
    if (typeof updates.tool_call_activity_timeout === 'number') {
      const timeoutMs = updates.tool_call_activity_timeout * 1000;
      this.activityMonitor.updateConfig({
        timeoutMs,
        enabled: timeoutMs > 0,
      });
    }
  }

  /**
   * Get the tool orchestrator (used when routing persistent-agent follow-ups)
   */
  getToolOrchestrator(): ToolOrchestrator {
    return this.toolOrchestrator;
  }


  /**
   * Get the interruption manager (used by ToolOrchestrator for permission denial handling)
   */
  getInterruptionManager(): InterruptionManager {
    return this.interruptionManager;
  }

  /**
   * Get the agent name
   */
  getAgentName(): string | undefined {
    return this.agentName;
  }

  /**
   * Get the scoped registry for this agent (used by ToolOrchestrator for tool execution context)
   */
  getScopedRegistry(): ScopedServiceRegistryProxy | undefined {
    return this.scopedRegistry;
  }

  /**
   * Get the agent depth (used by AgentTool for nesting depth tracking)
   */
  getAgentDepth(): number {
    return this.agentDepth;
  }

  /**
   * Get this agent's ActivityStream. For the main agent this is the root stream;
   * for a sub-agent it is the scoped child stream carrying only that agent's own
   * activity. The entered-agent ("fleet") view subscribes to this to render a
   * sub-agent's live transcript in isolation from the main conversation.
   */
  getActivityStream(): ActivityStream {
    return this.activityStream;
  }

  /**
   * Get the agent configuration (used by AgentTool for permission checks)
   */
  getAgentConfig(): AgentConfig {
    return this.config;
  }

  /**
   * Get the conversation manager (used by CleanupCallTool for removing tool results)
   */
  getConversationManager(): ConversationManager {
    return this.conversationManager;
  }

  /** Exact provider-ready body captured at the most recent send boundary. */
  getLastRequestPreview(): ModelRequestPreview | null {
    return this.lastRequestPreview ? structuredClone(this.lastRequestPreview) : null;
  }

  /** Payload-free runtime snapshot used by /debug dump while a turn is stuck. */
  getDebugState(): Record<string, unknown> {
    const activeMessages = this.conversationManager.getMessages();
    const transcript = this.conversationManager.getTranscript();
    const lastMessage = activeMessages.at(-1);
    const checkpoint = this.conversationManager.getCheckpoint();
    return {
      instanceId: this.instanceId,
      agentName: this.agentName,
      turnAdmissionActive: this.turnAdmissionActive,
      requestInProgress: this.invocationState.requestInProgress,
      turn: this.turnController.snapshot(),
      interruption: {
        interrupted: this.interruptionManager.isInterrupted(),
        cause: this.interruptionManager.getCause(),
      },
      compaction: this.agentCompactor.getDebugState(),
      context: {
        activeMessages: activeMessages.length,
        transcriptMessages: transcript.length,
        currentTokens: this.tokenManager.getCurrentTokenCount(),
        contextSize: this.tokenManager.getContextSize(),
        usagePercent: this.tokenManager.getContextUsagePercentage(),
        checkpointId: checkpoint?.id ?? null,
        checkpointGeneration: checkpoint?.generation ?? 0,
        // Where the input budget actually goes. Without this breakdown, a
        // context-starved session is indistinguishable from a compaction bug:
        // both look like "it keeps compacting and making no progress".
        budget: this.describeContextBudget(),
        lastMessage: lastMessage ? {
          role: lastMessage.role,
          id: lastMessage.id ?? null,
          timestamp: lastMessage.timestamp ?? null,
          toolCalls: lastMessage.tool_calls?.length ?? 0,
          toolCallId: lastMessage.tool_call_id ?? null,
        } : null,
      },
      lastForegroundRequest: this.lastRequestPreview ? {
        provider: this.lastRequestPreview.provider,
        url: this.lastRequestPreview.url,
      } : null,
    };
  }

  /**
   * Get the conversation history
   */
  public getConversationHistory(): Message[] {
    return this.conversationManager.getMessagesCopy();
  }

  /** Bounded exact authority for permission review; never copies the full transcript. */
  public getPermissionTask(): string | undefined {
    return permissionTask(this.conversationManager.getTranscript(), this.conversationManager.getCheckpoint()?.semanticState);
  }

  /**
   * Load messages into the conversation
   * Clears existing messages first, then loads the provided messages
   */
  public async loadMessages(messages: Message[]): Promise<void> {
    // Clear existing messages
    this.conversationManager.clearMessages();

    // Load provided messages
    this.conversationManager.addMessages(messages);

    // Recalculate token count after bulk load
    this.tokenManager.updateTokenCount(this.conversationManager.getMessages());

    logger.debug('[AGENT]', this.instanceId, 'Loaded', messages.length, 'messages');
  }


  /**
   * Queue tool call IDs for cleanup at end of turn
   * Used by cleanup-call tool to defer removals until after model's response completes
   * @param toolCallIds - Tool call IDs to remove
   */
  queueCleanup(toolCallIds: string[]): void {
    this.invocationState.pendingCleanupIds.push(...toolCallIds);
    logger.debug('[AGENT_CLEANUP]', this.instanceId, 'Queued cleanup for IDs:', toolCallIds);
  }

  /**
   * Execute queued cleanups at end of turn
   * Removes tool results that were marked for cleanup during the turn
   */
  private executePendingCleanups(): void {
    if (this.invocationState.pendingCleanupIds.length === 0) {
      return;
    }

    const idsToRemove = [...this.invocationState.pendingCleanupIds];
    this.invocationState.pendingCleanupIds = [];

    const result = this.conversationManager.removeToolResults(idsToRemove);

    // Recalculate token count after removal
    if (result.removed_count > 0) {
      this.tokenManager.updateTokenCount(this.conversationManager.getMessages());
    }

    logger.debug(
      '[AGENT_CLEANUP]',
      this.instanceId,
      'Executed pending cleanups:',
      result.removed_count,
      'removed,',
      result.not_found_ids.length,
      'not found'
    );
  }

  /**
   * Clear conversation history (used by AgentPoolService when reusing pooled agents)
   *
   * CRITICAL: This must be called when reusing a pooled agent to prevent context
   * seepage from previous tasks. Without this, agents retain their full conversation
   * history including tool calls and results from unrelated previous delegations.
   */
  clearConversationHistory(): void {
    this.conversationManager.clearMessages();
    this.checkpointTracker.reset();
    // Reset all active-window references, not only the numeric token count.
    this.tokenManager.resetContextTracking(this.conversationManager.getMessages());
    logger.debug(`[AGENT] Cleared conversation history for agent ${this.instanceId}`);
  }

  /**
   * Reset agent state for reuse in pool
   *
   * Encapsulates all cleanup logic required when returning an agent to the pool
   * for reuse. This is the single source of truth for agent reset operations.
   *
   * Clears:
   * - Conversation history (messages, checkpoint tracking, token count)
   * - Nested delegation contexts (prevents routing to stale agent instances)
   * - Per-invocation state (timeouts, cleanup queue)
   * - Loop detectors (thinking and response loop detection)
   * - Interruption state
   *
   * Does NOT reset:
   * - Agent configuration (isDelegatedAgent, allowedTools, etc.)
   * - Agent identity (instanceId, agentDepth)
   * - Service dependencies (modelClient, toolManager, activityStream)
   * - Readonly properties (agentDepth, scopedRegistry)
   *
   * CRITICAL: This prevents context pollution when reusing pooled agents.
   * System prompts and execution contexts are regenerated fresh on each invocation.
   */
  resetForReuse(): void {
    if (this.turnAdmissionActive || this.conversationOperations.hasWork || this.closing) throw new Error('Cannot reuse an active or closing agent');
    this.sessionRuntime?.dispose();
    ServiceRegistry.getInstance().get('tool_activation_registry')?.clear(this.instanceId);
    this.sessionRuntime = undefined;
    this.inputQueue.close();
    this.inputQueue = new ConversationInputQueue(() => this.isProcessing());
    // Clear conversation history (includes checkpoint tracking and token count)
    this.clearConversationHistory();

    // NOTE: Do NOT call delegationManager.clearAll() here!
    // The delegation manager is global/shared, so clearAll() would clear OTHER agents' delegations.
    // Individual delegation contexts are cleared via transitionToCompleting() and clear() when each
    // delegation completes in the tool code (AgentTool, SessionsTool)

    // Reset every per-invocation field (counters, cleanup queue, request flags)
    this.invocationState.reset();
    this.turnAdmissionActive = false;

    // Reset ALL loop detection (text patterns + tool cycle history)
    this.loopDetector.reset();

    // Reset interruption state
    this.interruptionManager.reset();

    // Reset turn timing for fresh invocation
    this.turnManager.clearTurn();

    // Drop focus ownership for pool reuse (prevents context seepage)
    this.focusScope.reset();
    this.focusReady = null;

    logger.debug(`[AGENT] Reset agent ${this.instanceId} for reuse`);
  }

  /**
   * Reset the tool call activity timer
   * Called by ToolOrchestrator when a tool call is executed
   */
  resetToolCallActivity(): void {
    this.activityMonitor.recordActivity();
  }

  /**
   * Pause activity monitoring
   *
   * Temporarily pauses the activity watchdog timer while preserving the last activity time.
   * Used for this agent's admitted tool operations and context reduction.
   *
   * Safe to call multiple times - subsequent calls are ignored if already paused.
   */
  pauseActivityMonitoring(): void {
    this.activityMonitor.pause();
  }

  /**
   * Resume activity monitoring
   *
   * Resumes this agent's watchdog after its paused operation settles.
   *
   * Safe to call multiple times - subsequent calls are ignored if already running.
   *
   * @param operationCompleted Whether the paused operation completed and earns
   * progress credit. Failures resume the watchdog without extending its deadline.
   */
  resumeActivityMonitoring(operationCompleted: boolean = true): void {
    this.activityMonitor.resume(operationCompleted);
  }

  /**
   * Start activity monitoring
   *
   * Monitors delegated agents (subagents) for token generation without tool calls.
   * If no tool calls occur within the timeout period, the agent is interrupted.
   */
  private startActivityMonitoring(): void {
    this.activityMonitor.start();
  }

  /**
   * Stop activity monitoring
   */
  private stopActivityMonitoring(): void {
    this.activityMonitor.stop();
  }

  /**
   * Abort the current generation for an internal, recoverable condition.
   */
  private interruptForRecovery(tag: string, cause: RecoverableInterruptionCause): void {
    const alreadyInterrupted = this.interruptionManager.isInterrupted();

    logger.debug(tag, this.instanceId, cause.reason);

    if (!alreadyInterrupted) {
      this.interruptionManager.interrupt(cause);
      void this.toolOrchestrator.cancelApprovals();
      this.stopActivityMonitoring();
    }
  }

  /** Handle activity timeout - invoked by ActivityMonitor */
  private handleActivityTimeout(elapsedMs: number): void {
    const elapsedSeconds = Math.round(elapsedMs / 1000);
    this.interruptForRecovery(
      '[AGENT_TIMEOUT]',
      { kind: 'activity_timeout', reason: `Activity timeout: no tool calls for ${elapsedSeconds} seconds` }
    );
  }

  /** Handle thinking loop - invoked by LoopDetector */
  private handleThinkingLoop(info: LoopInfo): void {
    this.interruptForRecovery('[THINKING_LOOP]', { kind: 'thinking_loop', reason: info.reason });
  }

  /** Handle response loop - invoked by LoopDetector */
  private handleResponseLoop(info: LoopInfo): void {
    this.interruptForRecovery('[RESPONSE_LOOP]', { kind: 'response_loop', reason: info.reason });
  }

  /**
   * Send a user message and get a response
   *
   * Main entry point for conversation turns. Handles:
   * - Adding user message to history
   * - Sending to LLM with function definitions
   * - Processing tool calls (if any)
   * - Returning final response
   *
   * @param message - User's message
   * @param executionContext - Optional execution context for this invocation
   * @returns Promise resolving to the assistant's final response
   */
  /**
   * Why the last turn was refused before it began, consumed by the caller
   * that reports the turn's outcome. Reading it clears it, so one block is
   * reported once.
   */
  takePromptBlockReason(): string | undefined {
    const reason = this.promptBlockReason;
    this.promptBlockReason = undefined;
    return reason;
  }

  async sendMessage(
    message: string,
    executionContext?: AgentExecutionContext,
    images?: string[]
  ): Promise<string> {
    const submittedContent = executionContext?.submittedContent ?? message;
    if (this.closing) throw new Error('Agent is closing and cannot admit a new turn');
    if (this.turnAdmissionActive) {
      throw new Error('Agent is already processing a turn; submit this message as an interjection instead.');
    }

    // Claim the agent before the first await. Preparation and finalization are
    // part of the turn too; allowing another sendMessage during either phase
    // corrupts the shared interruption, context, and lifecycle state. A hook
    // can hold its await open for its whole timeout, so it runs claimed and
    // the finally below releases the claim on its block path too.
    this.interruptionManager.reset();
    this.turnAdmissionActive = true;
    let finishTurn!: () => void;
    this.turnCompletion = new Promise<void>(resolve => { finishTurn = resolve; });
    try {
      // UserPromptSubmit belongs to the session, so only the root agent fires
      // it. A block answers the user directly, with no model call.
      const hookRunner = ServiceRegistry.getInstance().get('hook_runner');
      if (!this.config.isDelegatedAgent && !executionContext?.taskWake && !executionContext?.agentMessage
        && hookRunner?.hasHooks('UserPromptSubmit')) {
        const verdict = await hookRunner.run('UserPromptSubmit', { prompt: message });
        if (verdict.kind === 'block') {
          // No run starts, so the supervisor has no outcome to report for this
          // turn. Record the block so an automatic caller reports why the turn
          // produced nothing instead of reading a neighbouring run's outcome.
          this.promptBlockReason = verdict.reason;
          return verdict.reason;
        }
        if (verdict.additionalContext.length > 0) {
          message = [message, ...verdict.additionalContext].join('\n\n');
        }
      }

      const waitedForOperation = this.conversationOperations.hasWork;
      if (waitedForOperation) await this.conversationOperations.drain();
      if (this.closing) throw new Error('Agent is closing and cannot begin the admitted turn');
      if (this.interruptionManager.getCause()?.kind === 'user_cancel') {
        this.invocationState.agentEndEmitted = false;
        return await this.handleInterruption();
      }
      this.interruptionManager.reset();
      this.invocationState.requestInProgress = true;
      this.invocationState.agentEndEmitted = false;
      return await this.executeMessageTurn(message, executionContext, images, submittedContent);
    } finally {
      // executeMessageTurn owns normal cleanup. This covers failures during its
      // preparation phase, before the existing lifecycle try/finally begins.
      try {
        if (this.conversationOperations.hasWork) await this.conversationOperations.drain();
        if (this.invocationState.requestInProgress) await this.cleanupRequestState();
      } finally {
        // A turn that failed before it began can have mail too, and whoever sent it waits to hear.
        this.settleMail(false);
        this.turnAdmissionActive = false;
        finishTurn();
        this.sessionRuntime?.refresh();
        this.inputQueue.drain();
      }
    }
  }

  private async executeMessageTurn(
    message: string,
    executionContext?: AgentExecutionContext,
    images?: string[],
    submittedContent = message
  ): Promise<string> {
    const { parentCallId, maxDuration, thoroughness } = executionContext ?? {};
    this.activeExecutionContext = { parentCallId, maxDuration, thoroughness };
    let objectiveReminder: Message | undefined;

    if (!this.config.isDelegatedAgent && !executionContext?.taskWake && !executionContext?.agentMessage) {
      const registry = ServiceRegistry.getInstance();
      const policyManager = registry.get('run_policy_manager');
      const supervisor = registry.get('run_supervisor');
      const policy = policyManager?.getPolicy();
      if (policy?.completion === 'durable_objective' && supervisor && !supervisor.isRunning()) {
        const run = await supervisor.startRun(message, policy);
        objectiveReminder = createActiveObjectiveReminder(run, true);
      }
    }

    if (!this.config.isDelegatedAgent && executionContext?.allowedTools?.length) {
      ServiceRegistry.getInstance().get('trust_manager')?.allowForTask(policyFromToolList(executionContext.allowedTools));
    }

    // Reset all invocation-scoped state when a pooled agent is reused.
    this.toolOrchestrator.setParentCallId(parentCallId);
    this.turnManager.setMaxDuration(maxDuration);
    if (this.config.isDelegatedAgent) this.turnManager.resetTurn();

    // Requirements are per turn for the root agent: a stream-json session sends
    // many messages down one agent, and turn two must satisfy its requirements
    // on its own calls rather than inherit turn one's. A delegated agent keeps
    // its tracker for the whole objective, which may span several messages.
    if (!this.config.isDelegatedAgent) this.requirementValidator.reset();

    // Runtime assertion: catch depth corruption bugs early
    // This should never happen if AgentTool validates depth correctly,
    // but if it does happen, fail fast with a clear error
    if (this.agentDepth > AGENT_CONFIG.MAX_AGENT_DEPTH) {
      throw new Error(`Agent depth corruption detected: ${this.agentDepth} exceeds maximum ${AGENT_CONFIG.MAX_AGENT_DEPTH}`);
    }

    // Wait for focus to be ready if it was set during construction
    if (this.focusReady) {
      await this.focusReady;
      this.focusReady = null; // Clear after first use
    }

    // Capture parent reference at turn start to ensure paired pause/resume use same reference
    // This prevents count corruption if parentAgent changes during sendMessage execution

    let delegationSucceeded = true;
    try {
      // Start activity monitoring for delegated agents
      this.startActivityMonitoring();

      // Reset all loop detection (tool cycles and text loops) on new user input
      this.loopDetector.reset();

      // Reset internal recovery tracking on new user input
      this.invocationState.recoveryAttempts = 0;
      this.invocationState.recoverySuccessStreak = 0;
      this.captureTodoBaseline();

      this.turnController.start();

      // Reset cleanup queue on new user input
      this.invocationState.pendingCleanupIds = [];

      // Reset checkpoint counters at turn start
      // Ensures counters only track within this turn, not across turns
      // Counters accumulate across all tool calls in this turn (including continuation loops)
      this.checkpointTracker.reset();

      // Reset turn start time for delegated agents on each new turn
      if (this.config.isDelegatedAgent && this.turnManager.getMaxDuration() !== undefined) {
        this.turnManager.resetTurn();
      }

      // Notify lifecycle services about user message
      this.lifecycleHandler.notifyUserMessageStart();

      // Capture user prompt for this turn
      // Used for checkpoint reminders to remind agent of current turn's goal
      // Updated each turn since user messages provide natural cross-turn checkpoints
      this.checkpointTracker.setInitialPrompt(message);

      // Add user message
      const userMessage: Message = {
        role: 'user',
        content: message,
        timestamp: Date.now(),
        images,
        metadata: {
          ...(submittedContent === message ? {} : { submittedContent }),
          ...(executionContext?.agentMessage && provenance(executionContext.agentMessage)),
          ...(executionContext?.taskWake && { taskWake: true, backgroundTaskResult: true, marks: [...executionContext.taskWake] }),
        },
      };
      this.addMessage(userMessage);
      executionContext?.onMessageAdmitted?.();
      if (objectiveReminder) this.conversationManager.addMessage(objectiveReminder);

      // If the previous request was interrupted, add a system reminder
      if (this.interruptionManager.wasRequestInterrupted()) {
        // PERSIST: false - Ephemeral, one-time navigation signal after interruption
        const systemReminder = createInterruptionReminder();
        this.conversationManager.addMessage(systemReminder);
        logger.debug('[AGENT_INTERRUPTION]', this.instanceId, 'Injected system reminder after interruption');

        // Reset the flag after injecting the reminder
        this.interruptionManager.clearWasInterrupted();
      }

      // The initiating user message is a durable run boundary. Commit it before
      // making an endpoint request so a crash cannot strand an unrecorded prompt.
      await this.sessionPersistence.commitTurnStart();

      // Surface relevant long-term memory as background context (main agent only).
      // Each version is shown once per context window; the service applies strict caps.
      if (!this.config.isDelegatedAgent) {
        await this.injectRelevantMemory(message);
      }

      // Emit user message event
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.AGENT_START,
        timestamp: Date.now(),
        data: {
          message,
          isDelegatedAgent: this.config.isDelegatedAgent || false,
          instanceId: this.instanceId,
          agentName: this.config.agentType || 'ally',
        },
      });

      if (executionContext?.attach) {
        this.pauseActivityMonitoring();
        try { await executionContext.attach(); }
        finally { this.resumeActivityMonitoring(!this.interruptionManager.isInterrupted()); }
      }

      // Send to LLM and process response
      const response: LLMResponse = this.interruptionManager.isInterrupted()
        ? { role: 'assistant', content: '', interrupted: true }
        : await this.getLLMResponse({ parentCallId, maxDuration, thoroughness });

      // Process response (handles both tool calls and text responses)
      // Note: processLLMResponse handles interruptions internally (both cancel and interjection types)
      const responseContext = {
        parentCallId,
        maxDuration,
        thoroughness,
      };
      let finalResponse = await this.processLLMResponse(response, responseContext);

      // Finalization contains awaits (native checkpoint adoption and lifecycle
      // services). An interjection can arrive during either one. Re-enter the
      // model loop before ending the turn so that message is never orphaned.
      const continuePendingInterruption = async (): Promise<boolean> => {
        if (!this.interruptionManager.isInterrupted()) return false;
        const cause = this.interruptionManager.getCause();
        if (cause?.kind === 'user_interjection') {
          this.prepareInterjectionContinuation();
          const continuation = await this.getLLMResponse(responseContext);
          finalResponse = await this.processLLMResponse(continuation, responseContext);
          return true;
        }
        if (isRecoverableInterruption(cause)) {
          finalResponse = await this.continueAfterRecovery(cause, responseContext);
          return true;
        }
        return false;
      };

      // The reply is whole. What arrived while it was written is the next step.
      const continueWithMail = async (): Promise<boolean> => {
        if (!this.mail.length || this.interruptionManager.isInterrupted()) return false;
        this.startActivityMonitoring();
        const continuation = await this.getLLMResponse(responseContext);
        finalResponse = await this.processLLMResponse(continuation, responseContext);
        return true;
      };

      while (true) {
        if (this.conversationOperations.hasWork) await this.conversationOperations.drain();
        await this.adoptPendingNativeCompaction();
        if (await continuePendingInterruption() || await continueWithMail()) continue;
        if (this.interruptionManager.isInterrupted()) {
          this.turnController.finish('interrupted');
          return await this.handleInterruption();
        }

        this.executePendingCleanups();
        await this.lifecycleHandler.handlePostResponse(
          this.conversationManager.getMessages(),
          (ids) => this.queueCleanup(ids)
        );
        if (await continuePendingInterruption() || await continueWithMail()) continue;
        if (this.interruptionManager.isInterrupted()) {
          this.turnController.finish('interrupted');
          return await this.handleInterruption();
        }
        break;
      }

      delegationSucceeded = this.turnController.snapshot().state !== 'failed';

      // Stop is a session event, so it belongs to the root agent. The verdict
      // is recorded; continuing a turn on a block waits for a caller that
      // needs it.
      const stopRunner = ServiceRegistry.getInstance().get('hook_runner');
      if (!this.config.isDelegatedAgent && stopRunner?.hasHooks('Stop')) {
        const verdict = await stopRunner.run('Stop', { stop_hook_active: false });
        if (verdict.kind === 'block') {
          logger.info('[AGENT]', this.instanceId, 'Stop hook asked to continue:', verdict.reason);
        }
      }

      this.emitAgentEnd(!delegationSucceeded, delegationSucceeded ? undefined : 'model_error', finalResponse);
      this.turnController.finish(delegationSucceeded ? 'completed' : 'failed');
      return finalResponse;
    } catch (error) {
      logger.debug('[AGENT]', this.instanceId, 'sendMessage caught exception:', error instanceof Error ? error.message : String(error));
      // Mark delegation as failed for parent activity monitoring
      delegationSucceeded = false;
      this.turnController.finish(isPermissionDeniedError(error) ? 'interrupted' : 'failed', describeError(error));

      // Handle permission denial - check if user provided instructions via INSTRUCT option
      if (isPermissionDeniedError(error)) {
        // Check if there's a pending user interjection (from INSTRUCT option)
        // Expected message order: [assistant with tool_use] → [user interjection] → [tool result: denied]
        // The interjection is added AFTER the assistant message but BEFORE the tool result
        const messages = this.conversationManager.getMessages();
        const lastAssistantIdx = this.findLastAssistantMessageIndex(messages);

        if (this.hasPendingInterjection(messages, lastAssistantIdx)) {
          // User provided instructions via INSTRUCT - continue processing with interjection loop
          return await this.continueWithInterjection({
            parentCallId,
            maxDuration,
            thoroughness,
          });
        }

        // No interjection - treat as critical interruption
        return this.endInterrupted(error.notice);
      }

      if (this.interruptionManager.isInterrupted()) {
        // Handle interruption (user cancel or unexpected interruption during error)
        // Note: Activity timeouts are handled in processLLMResponse, not here,
        // because they return successfully with interrupted:true rather than throwing
        return await this.handleInterruption();
      }
      this.recordTurnFailure(formatError(error));
      throw error;
    } finally {
      // Emit AGENT_END for this agent's lifecycle (ensures cleanup even on unhandled errors).
      // emitAgentEnd() has an internal guard to prevent duplicate emissions - error/interruption
      // handlers that already called emitAgentEnd(true) won't cause a second emission here.
      this.emitAgentEnd(!delegationSucceeded);

      try { await this.cleanupRequestState(); }
      finally { this.settleMail(delegationSucceeded && this.turnController.snapshot().state === 'completed'); }
    }
  }

  /**
   * Handle request interruption
   *
   * For timeouts on delegated agents, throws an error (tool failure).
   * For user interruptions or main agent, returns a message.
   */
  private async handleInterruption(): Promise<string> {
    const cause = this.interruptionManager.getCause();
    const failed = isRecoverableInterruption(cause);
    const message = failed ? cause.reason : PERMISSION_MESSAGES.USER_FACING_INTERRUPTION;

    if (!this.config.isDelegatedAgent) {
      await ServiceRegistry.getInstance().get('run_supervisor')?.cancel(message);
    }

    this.turnController.finish(cause?.kind === 'activity_timeout' && this.config.isDelegatedAgent ? 'failed' : 'interrupted', message);
    await this.endInterrupted(message, { cause: cause?.kind, failed });

    // Clear interruption state
    this.interruptionManager.reset();

    // Timeouts on subagents should fail as tool errors
    if (cause?.kind === 'activity_timeout' && this.config.isDelegatedAgent) {
      throw new Error(message);
    }

    // User interruptions return message gracefully
    return message;
  }

  /** Say in the conversation that the turn stopped here, end it, and return what was said. */
  private async endInterrupted(text: string, { cause, failed = false }: { cause?: string; failed?: boolean } = {}): Promise<string> {
    this.interruptionManager.markRequestAsInterrupted();
    if (!this.invocationState.agentEndEmitted) {
      const changedFiles = !failed && await this.hasChangedFiles();
      // An agent is done once it stops, so it does not ask what to do instead.
      const said = this.config.isDelegatedAgent && !failed ? 'Interrupted.' : text;
      this.conversationManager.recordMark({ kind: 'interrupted', text: said, ...(failed && { failed }), ...(changedFiles && { changedFiles }) });
      this.emitAgentEnd(true, cause);
    }
    return text;
  }

  /** Whether this turn has changed files, which the user can take back. */
  private async hasChangedFiles(): Promise<boolean> {
    if (this.config.isDelegatedAgent) return false;
    const since = this.getMessages().findLast(isSubmittedPrompt)?.timestamp;
    const patches = since && await ServiceRegistry.getInstance().get('patch_manager')?.getPatchesSinceTimestamp(since);
    return !!patches && patches.length > 0;
  }

  /**
   * Clean up request state after completion or error
   */
  private async cleanupRequestState(): Promise<void> {
    this.vision.clear();
    await this.toolOrchestrator?.cancelApprovals();
    if (!this.config.isDelegatedAgent) ServiceRegistry.getInstance().get('trust_manager')?.endTask();
    this.invocationState.requestInProgress = false;
    this.invocationState.agentEndEmitted = false;
    this.interruptionManager.cleanup();
    this.stopActivityMonitoring();
    this.loopDetector.stopTextDetectors();
    this.lifecycleHandler.notifyOllamaInactive();
  }

  /**
   * Interrupt the current request
   *
   * Called when user presses Ctrl+C or submits a message during an ongoing request.
   * Immediately cancels the LLM request and sets interrupt flag for graceful cleanup.
   *
   * @param cause - User action that stopped generation
   */
  interrupt(cause: UserInterruptionCause = { kind: 'user_cancel' }): void {
    if (cause.kind === 'user_cancel' && !this.closing) this.inputQueue.interrupt();
    if (this.isInterruptible()) {
      // Set interruption state and abort this agent's request signal. Because the
      // signal handed to ModelClient.send() is owned by this agent's
      // InterruptionManager, this cancels the in-flight LLM request immediately
      // and scoped to this agent alone — no global client cancellation.
      this.interruptionManager.interrupt(cause);
      void this.toolOrchestrator.cancelApprovals();

      // An interjection supersedes the current generation but continues the
      // same admitted turn. Keep its orchestration watchdog alive; terminal
      // cancellation ends the turn and therefore stops monitoring.
      if (cause.kind !== 'user_interjection') {
        this.stopActivityMonitoring();
      }

    }
  }

  /**
   * Check if a request is currently in progress
   */
  canAcceptSteering(): boolean {
    return this.turnAdmissionActive && this.invocationState.requestInProgress && !this.invocationState.agentEndEmitted;
  }

  isProcessing(): boolean {
    return this.turnAdmissionActive;
  }

  /** Whether interrupt() has something to stop. A compaction can run between turns. */
  isInterruptible(): boolean {
    return this.turnAdmissionActive || this.conversationOperations.active;
  }

  /**
   * Add a message to the turn in progress: what the user said, or at the next
   * step what an agent did.
   */
  addUserInterjection(message: string, agentMessage?: AgentMessageSource): void {
    this.turnController.acceptDirection();
    // The new message answers the text before it. Recorded the other way round,
    // the model would carry on from its own words and ignore the direction.
    this.recordStreamedReply();
    this.conversationManager.addMessage({
      role: 'user',
      content: message,
      timestamp: Date.now(),
      metadata: { isInterjection: true, ...(agentMessage && provenance(agentMessage)) },
    });

    // An interjection is new external evidence, just like the user input that
    // starts a turn. Do not charge the revised request for a recovery attempt
    // or unfinished-work continuation made before it arrived, and do not
    // compare the next generation's text against repetition accumulated under
    // the superseded instruction.
    this.invocationState.recoveryAttempts = 0;
    this.invocationState.recoverySuccessStreak = 0;
    this.invocationState.unfinishedWorkContinuations = 0;
    this.captureTodoBaseline();
    this.loopDetector.resetTextDetectors();

    logger.debug('[AGENT_INTERJECTION]', this.instanceId, 'User interjection added:', message.substring(0, 50));
  }

  /**
   * Agent communication uses the same serialized owner as human input, with
   * explicit provenance. Unlike the user's word it waits for the next step of a
   * turn, and never cuts a reply short.
   */
  receiveAgentMessage(message: string, source: AgentMessageSource): {
    kind: 'delivered' | 'queued'; admitted: Promise<boolean>; completion: Promise<import('../services/SessionRuntime.js').SubmissionResult<string>>;
  } {
    if (this.canAcceptSteering()) {
      const read = new Promise<boolean>(settle => { this.mail.push({ text: message, source, settle }); });
      this.interruptionManager.announceArrival(source.sender);
      return { kind: 'queued', admitted: read, completion: read.then(() => ({ kind: 'steered' })) };
    }
    if (source.forNextTurn) {
      const recorded = this.recordTogether([agentTurn(message, source)]).then(() => true, () => false);
      return { kind: 'queued', admitted: recorded, completion: recorded.then(() => ({ kind: 'steered' })) };
    }
    let acknowledge!: (accepted: boolean) => void;
    const admitted = new Promise<boolean>(resolve => { acknowledge = resolve; });
    const completion = this.getSession().submit(message, {
      mode: 'internal', execute: text => this.sendMessage(text, {
        agentMessage: source, onMessageAdmitted: () => acknowledge(true),
      }),
    });
    void completion.then(() => acknowledge(false), () => acknowledge(false));
    return { kind: 'queued', admitted, completion };
  }

  /** Between two steps, take in what arrived during the last one. */
  private readMail(): void {
    this.interruptionManager.acknowledgeArrivals();
    for (const { text, source, settle } of this.mail.splice(0)) {
      if (source.isCurrent?.() !== false) this.addUserInterjection(text, source);
      settle(true);
    }
  }

  /** What arrived after the last step begins a turn of its own. Where the user or a failure ended this one, the next turn finds it. */
  private settleMail(completed: boolean): void {
    this.interruptionManager.acknowledgeArrivals();
    for (const { text, source, settle } of this.mail.splice(0)) {
      if (completed && !source.forNextTurn && source.isCurrent?.() !== false) {
        void this.receiveAgentMessage(text, source).admitted.then(settle);
        continue;
      }
      if (source.isCurrent?.() !== false) {
        this.conversationManager.addMessage(agentTurn(text, source));
      }
      settle(true);
    }
  }

  /**
   * Note how work ended that a call started, in the conversation if it still is
   * the one with that call, and in the saved ones that have it too.
   * Work that ends with Ally was interrupted, which needs no note.
   */
  recordTaskEnd(work: StartedWork, end: TaskEnd): void {
    if (this.closing) return;
    const isOpen = this.conversationView.hasCall(work.callId);
    if (isOpen) this.conversationManager.recordMark({ kind: 'task', callId: work.callId, ...end });
    this.sessionPersistence.recordTaskEnd(work, end, isOpen);
  }

  /** Re-arm per-turn safeguards before processing queued user direction. */
  private prepareInterjectionContinuation(): void {
    this.interruptionManager.reset();
    this.loopDetector.resetTextDetectors();
    this.startActivityMonitoring();
  }

  /**
   * Start tool execution by creating a fresh AbortController
   * Called at the beginning of each tool execution batch
   * @returns AbortSignal for the tool execution
   */
  private startToolExecution(): AbortSignal {
    this.turnController.beginToolExecution();
    return this.interruptionManager.startToolExecution();
  }

  /**
   * Get the current tool abort signal
   * Used by ToolOrchestrator to pass signal to tools
   * @returns AbortSignal if available, undefined otherwise
   */
  getToolAbortSignal(): AbortSignal | undefined {
    return this.interruptionManager.getToolAbortSignal();
  }

  getWaitSignal(): AbortSignal {
    return this.interruptionManager.getWaitSignal();
  }

  getTurnInterruptionSignal(): AbortSignal | undefined {
    return this.interruptionManager.getTurnInterruptionSignal();
  }

  /**
   * Get the turn start time for delegated agents
   * Used by ToolOrchestrator to calculate elapsed turn duration
   * @returns Turn start timestamp (ms since epoch) if delegated agent, undefined otherwise
   */
  getTurnStartTime(): number | undefined {
    return this.turnManager.getTurnStartTime();
  }

  /**
   * Get the maximum duration for this agent in minutes
   * Used by ToolOrchestrator to inject time reminder system messages
   * @returns Maximum duration in minutes if set, undefined otherwise
   */
  getMaxDuration(): number | undefined {
    return this.turnManager.getMaxDuration();
  }

  /**
   * Get response from LLM
   *
   * @param executionContext - Execution context for this invocation
   * @returns LLM response with potential tool calls
   */
  private getLatestUserText(): string | undefined {
    return this.conversationManager.getMessages().findLast(message => message.role === 'user' && !message.metadata?.backgroundTaskResult)?.content;
  }

  /** Recompute eligibility for both requests and discovery after any policy change. */
  private selectRequestTools() {
    // Get function definitions from tool manager
    const excludeTools: string[] = [];
    if (this.config.isDelegatedAgent) {
      excludeTools.push(...TOOL_NAMES.TODO_MANAGEMENT_TOOLS, ...this.toolManager.getMainAgentOnlyToolNames());
    }

    // Human-input tools are unavailable in automatic runs. This is a schema
    // filter for model efficiency; FormManager/PlanModeManager enforce the same
    // invariant at runtime for defense in depth.
    const runtimeRegistry = ServiceRegistry.getInstance();
    const runPolicyManager = runtimeRegistry.get('run_policy_manager');
    if (runPolicyManager?.getPolicy().completion !== 'durable_objective') {
      excludeTools.push(...DURABLE_OBJECTIVE_TOOLS);
    }
    const planModeManager = runtimeRegistry.get('plan_mode_manager');
    if (runPolicyManager && !runPolicyManager.isInteractionAvailable()) {
      excludeTools.push(...this.toolManager.getInteractiveToolNames(), 'enter-plan-mode');
      // Allow-all can be turned on during plan mode, which must still be able to end.
      if (!planModeManager?.isActive()) excludeTools.push(...PLAN_MODE_TOOLS);
    }

    const conversationMessages = this.conversationManager.getMessages();
    const latestUserText = this.getLatestUserText();
    const toolSelectionContext = {
      planModeActive: planModeManager?.isActive() ?? false,
      latestUserText,
      backgroundTasks: runtimeRegistry.get('background_task_registry')?.list() ?? [],
      hasPersistentAgent: !!this.parentAgent || (runtimeRegistry.get('agent_pool')?.getAgentIds().length ?? 0) > 0,
      hasToolResults: conversationMessages.some(message => message.role === 'tool'),
      hasCheckpoint: this.conversationManager.hasCheckpoint(),
    };

    const availableFunctions = this.toolManager.getFunctionDefinitions(
      excludeTools.length > 0 ? excludeTools : undefined,
      this.config.allowedTools  // Pass allowed tools list for restriction
    );

    // Tool schemas are paid on every request and are never reclaimable, so on a
    // small window they must not crowd out the conversation. Send the core loop
    // plus whatever the agent has loaded on demand, and advertise the rest.
    const stable = this.usesStablePromptPrefix();
    const withApprovalControl = this.toolOrchestrator.hasPendingApprovals || stable
      ? [...availableFunctions, cancelApprovalDefinition] : availableFunctions;
    const disallowed = runtimeRegistry.get('trust_manager')?.getDisallowedToolPatterns();
    const fresh = selectRuntimeToolSurface({
      context: toolSelectionContext,
      definitions: this.toolOrchestrator.hasPendingApprovals
        ? [...availableFunctions, cancelApprovalDefinition] : availableFunctions,
      schemaBudget: toolSchemaBudget(this.tokenManager.getContextSize(), this.appConfig.max_tokens),
      activated: runtimeRegistry.get('tool_activation_registry')?.get(this.instanceId),
      requested: runtimeRegistry.get('tool_activation_registry')?.getRequested(this.instanceId),
      disallowed,
      // Completion requirements must remain directly callable, including
      // legacy requirements and every alternative in a one-of requirement.
      pinned: [
        ...(this.toolOrchestrator.hasPendingApprovals ? [CANCEL_APPROVAL] : []),
        ...this.requiredToolTracker.getRequiredTools(),
        ...(this.config.requirements?.required_tools_all ?? []),
        ...(this.config.requirements?.required_tools_one_of ?? []),
        ...(runtimeRegistry.get('structured_output_sink') ? [STRUCTURED_OUTPUT_TOOL] : []),
      ],
      estimateTokens: text => this.tokenManager.estimateTokens(text),
    });
    return { ...fresh, stable: stable ? { universe: withApprovalControl, disallowed,
      interactive: runPolicyManager?.isInteractionAvailable() ?? true } : undefined };
  }

  /** `prompt_stability` auto follows the transport's stablePromptPrefix capability. */
  private usesStablePromptPrefix(): boolean {
    return resolvePromptStabilityMode(this.appConfig.prompt_stability, this.modelClient.capabilities?.stablePromptPrefix) === 'stable';
  }

  /** Caches are model-scoped and restart at a checkpoint: the tool surface and system prompt share this boundary. */
  private promptPrefixEpoch(): string {
    return `${this.modelClient.providerId}\u0000${this.modelClient.modelName}\u0000${this.conversationManager.getCheckpointId() ?? ''}`;
  }

  /** Cached providers: the transmitted surface only grows within a checkpoint/model epoch. */
  private stabilizeToolSurface(exposure: ReturnType<Agent['selectRequestTools']>) {
    if (!exposure.stable) {
      this.toolSurfaceStabilizer.reset();
      return exposure;
    }
    return this.toolSurfaceStabilizer.stabilize({
      epoch: this.promptPrefixEpoch(),
      universe: exposure.stable.universe,
      fresh: exposure,
      early: earlySurfaceTools({ delegated: !!this.config.isDelegatedAgent, interactive: exposure.stable.interactive }),
      disallowed: exposure.stable.disallowed,
      // Automatic mode keeps built-ins warm and loads extension schemas on demand.
      // Explicit stable mode retains eager loading for integration-heavy workflows.
      deferUntilRequested: this.appConfig.prompt_stability === 'stable' ? undefined
        : name => Boolean(this.toolManager.getTool(name)?.pluginName),
      schemaBudget: toolSchemaBudget(this.tokenManager.getContextSize(), this.appConfig.max_tokens),
      estimateTokens: text => this.tokenManager.estimateTokens(text),
    });
  }

  private async resumeApprovals(wait: boolean): Promise<boolean> {
    if (!this.toolOrchestrator.hasPendingApprovals || this.interruptionManager.isInterrupted()) return false;
    // A text-only draft is superseded by the deferred result. Clear it before
    // the tool leaves awaiting_user, even if the decision is already queued.
    if (wait) {
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.ASSISTANT_MESSAGE_DISCARDED,
        timestamp: Date.now(),
        parentId: this.activeExecutionContext?.parentCallId,
        data: { reason: 'pending_approval' },
      });
    }
    this.pauseActivityMonitoring();
    try {
      return await this.toolOrchestrator.resumeApprovals(wait, this.getTurnInterruptionSignal(), (call, result) => {
        if (result.error_type === 'approval_cancelled') {
          this.autoSaveSession();
          return;
        }
        const name = call.function.name;
        if (this.requiredToolTracker.hasRequiredTools()) this.requiredToolTracker.markCalled(name);
        if (this.requirementValidator.hasRequirements()) this.requirementValidator.recordToolCall(name, result.success);
        this.loopDetector.recordToolCalls([call], [result]);
        if (result.success) {
          this.turnController.recordProgress('approved:' + call.id);
          this.invocationState.unfinishedWorkContinuations = 0;
        }
        this.autoSaveSession();
      });
    } finally {
      this.resumeActivityMonitoring(!this.interruptionManager.isInterrupted());
    }
  }

  private async getLLMResponse(executionContext: AgentExecutionContext): Promise<LLMResponse> {
    if (this.toolOrchestrator.hasPendingApprovals) await this.resumeApprovals(false);
    if (this.conversationOperations.hasWork) await this.conversationOperations.drain();
    this.readMail();
    // Per-turn round-trip backstop: stop a runaway loop (e.g. a model that keeps
    // emitting empty/malformed output or never satisfies a requirement) before it
    // fills the context window. Returns a plain text response with no tool calls,
    // so the loop terminates gracefully on the next processing pass.
    if (!this.turnController.beginModelCall()) {
      const snapshot = this.turnController.snapshot();

      const registry = ServiceRegistry.getInstance();
      const runPolicy = registry.get('run_policy_manager')?.getPolicy();
      const runSupervisor = registry.get('run_supervisor');
      if (snapshot.terminationReason === 'no_progress') {
        const content = this.getBudgetStopMessage();
        if (!this.config.isDelegatedAgent && runSupervisor?.isRunning()) await runSupervisor.block(content);
        return { role: 'assistant', content };
      }
      if (!this.config.isDelegatedAgent && runPolicy?.completion === 'durable_objective' && runSupervisor?.isRunning()) {
        this.turnController.rollover();
        await runSupervisor.rolloverEpoch(snapshot.terminationReason ?? 'round_trip_budget');
        await this.checkAutoCompaction();
        if (this.turnController.beginModelCall()) {
          logger.info('[AGENT]', this.instanceId, 'Rolled durable objective into a new safety-budget epoch');
        } else {
          await runSupervisor.block('Unable to begin a new safety-budget epoch');
          return { role: 'assistant', content: 'The durable objective could not start a new execution epoch.', error: true };
        }
      } else {

        // Explain once. Any of the turn's many continuation/retry paths can
        // re-enter here after the budget trips; without this guard each one
        // appends another copy of the same notice.
        if (!this.turnController.claimBudgetNotice()) {
          return { role: 'assistant', content: '' };
        }

        logger.warn('[AGENT]', this.instanceId, `Reached per-turn round-trip limit (${AGENT_CONFIG.MAX_LLM_ROUNDTRIPS_PER_TURN}); stopping to avoid an unbounded loop`);
        return {
          role: 'assistant',
          content: this.getBudgetStopMessage(),
        };
      }
    }

    // Headless runs do not have the React wake hook. Drain completed delegated
    // work before every model request so results are delivered exactly once even
    // when the parent is otherwise idle or only producing progress prose.
    {
      const completed = ServiceRegistry.getInstance()
        .get('background_task_registry')
        ?.drainCompletedAgentResults(this.instanceId) ?? [];
      if (completed.length > 0) {
        const report = completed.map((task) => {
          const body = task.status === 'done'
            ? task.result ?? '(no output)'
            : `[${task.status}] ${task.error ?? task.result ?? 'no output'}`;
          return `Background agent ${task.id} ${task.status}. Result:\n${body}`;
        }).join('\n\n');
        this.conversationManager.addMessage({
          role: 'system',
          content: report.slice(-200_000),
          timestamp: Date.now(),
          metadata: { backgroundTaskResult: true, persistent: true, marks: completed.map(agentArrival) },
        });
      }
    }

    const latestUserText = this.getLatestUserText();
    const exposure = this.stabilizeToolSurface(this.selectRequestTools());
    ServiceRegistry.getInstance().get('tool_activation_registry')
      ?.setAvailable(this.instanceId, () => this.selectRequestTools().eligible);
    const functions = exposure.exposed;
    this.deferredTools = exposure.deferred;
    this.lastRequestFunctions = [...functions];

    // Generate or regenerate system prompt with current context (todos, etc.) before each LLM call
    // Works for both main agent and delegated agents
    // This ensures resumed sessions and new sessions both have proper system prompts
    const { getAgentSystemPrompt, getMainSystemPrompt, getContextSections } = await import('../prompts/systemMessages.js');
    const reasoningEffort = slotEffort(this.appConfig, 'ally');
    const contextSections = await getContextSections({
      includeProjectInstructions: !this.config.baseAgentPrompt,
      tokenManager: this.tokenManager,
      reasoningEffort,
    });
    const buildSystemPrompt = () => this.config.baseAgentPrompt
      ? getAgentSystemPrompt({
        agentSystemPrompt: this.config.baseAgentPrompt,
        taskPrompt: this.config.taskPrompt || '',
        tokenManager: this.tokenManager,
        reasoningEffort,
        thoroughness: executionContext.thoroughness,
        contextSections,
      })
      : getMainSystemPrompt({
        tokenManager: this.tokenManager,
        isOnceMode: this.config.isOnceMode ?? this.config.isScheduledRun ?? false,
        reasoningEffort,
        isScheduledRun: this.config.isScheduledRun ?? false,
        scheduledTaskId: this.config.scheduledTaskId,
        contextSections,
      });

    // Update existing system message or create new one if missing
    const existingSystemMessage = this.conversationManager.getSystemMessage();
    let updatedSystemPrompt: string;
    if (this.usesStablePromptPrefix()) {
      const latched = await this.systemPromptLatch.resolve({
        epoch: this.promptPrefixEpoch(),
        relatch: existingSystemMessage?.role !== 'system',
        sections: contextSections,
        build: buildSystemPrompt,
      });
      updatedSystemPrompt = latched.prompt;
      if (latched.update) this.conversationManager.addMessage(latched.update);
    } else {
      this.systemPromptLatch.reset();
      updatedSystemPrompt = await buildSystemPrompt();
    }
    // Commits this agent already saw in a result are not news. Only checked when HEAD moved.
    const repositoryChange = await this.repositoryTracker.poll(text => this.conversationManager.getMessages()
      .some(message => (message.role === 'tool' || message.metadata?.backgroundTaskResult) && message.content.includes(text)));
    if (repositoryChange) {
      this.conversationManager.addMessage(repositoryChange);
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Announced a repository change');
    }
    const fileChanges = await this.workingFiles.poll();
    if (fileChanges) {
      this.conversationManager.addMessage(fileChanges);
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Announced file changes');
    }
    if (existingSystemMessage?.role === 'system') {
      existingSystemMessage.content = updatedSystemPrompt;
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Updated existing system prompt');
    } else {
      // No system message exists (e.g., after session resume) - create one
      const systemMessage = {
        role: 'system' as const,
        content: updatedSystemPrompt,
      };
      // Prepend system message to the beginning of conversation
      const currentMessages = this.conversationManager.getMessages();
      this.conversationManager.replaceActiveMessages([systemMessage, ...currentMessages]);
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Created new system prompt (missing after session resume)');
    }

    // Dynamic prompt generation can materially change the system message, so
    // refresh accounting before deciding whether auto-compaction is needed.
    this.tokenManager.updateTokenCount(this.conversationManager.getMessages());

    // Build volatile context before planning so the budget is the request the
    // model will actually receive, not a smaller approximation.
    const { getDynamicContextBlock } = await import('../prompts/systemMessages.js');
    const baseDynamicContext = await getDynamicContextBlock({
      includeTodos: !this.config.isDelegatedAgent,
      includePlanMode: !this.config.isDelegatedAgent,
      includeTime: Boolean(this.config.isScheduledRun) || needsTemporalContext(latestUserText),
    });

    // The catalogue of withheld tools is durable, not volatile: its content is
    // stable across turns (it changes only when a deferred tool is loaded), so
    // it lives in conversation history — counted in the request budget through
    // the message list — and is re-emitted only on change. See
    // ensureDeferredToolCatalogueMessage() for the cache rationale.
    this.ensureDeferredToolCatalogueMessage();

    // Orchestrator guidance from the last tool batch (runtime status, checkpoint, time, cycle) rides the same trailing
    // ephemeral reminder as the volatile context: same round-trip the model
    // always saw it in, but as tail content whose strip never edits history
    // mid-sequence.
    const lastUserMessage = this.conversationManager.getMessages().findLast(isActualUserMessage);
    const guidance = this.toolOrchestrator.drainBatchReminders(
      `${lastUserMessage?.id ?? ''}:${this.conversationManager.getCheckpointId() ?? ''}`
    ).filter(Boolean).join('\n\n');
    const dynamicContext = [baseDynamicContext, guidance]
      .filter(part => part && part.length > 0)
      .join('\n\n');

    if (this.vision.hasWork) {
      const user = this.conversationManager.getMessages().findLast(isActualUserMessage);
      this.pauseActivityMonitoring();
      try {
        await this.vision.inspect(this.appConfig, user?.metadata?.submittedContent ?? user?.content ?? '',
          this.interruptionManager.beginRequest(), (message, severity) => this.emitEvent({
            id: this.generateId(), type: ActivityEventType.STATUS_MESSAGE, timestamp: Date.now(),
            parentId: executionContext.parentCallId, data: { message, severity, transient: severity ? undefined : 'vision' },
          }), evidence => this.conversationManager.addMessage(evidence));
      } finally {
        this.resumeActivityMonitoring(!this.interruptionManager.isInterrupted());
      }
      if (this.interruptionManager.isInterrupted()) return { role: 'assistant', content: '', interrupted: true };
    }

    // Auto-compaction: the budget planner decides from absolute request budgets.
    await this.checkAutoCompaction(functions, dynamicContext);

    // Log conversation state before sending to LLM
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Sending', this.conversationManager.getMessageCount(), 'messages to LLM');
    if (logger.isDebugEnabled()) {
      this.conversationManager.getMessages().forEach((msg, idx) => {
        const preview = msg.content.length > TEXT_LIMITS.MESSAGE_PREVIEW_MAX ? msg.content.slice(0, TEXT_LIMITS.MESSAGE_PREVIEW_MAX - 3) + '...' : msg.content;
        const toolInfo = msg.tool_calls ? ` toolCalls:${msg.tool_calls.length}` : '';
        const toolCallId = msg.tool_call_id ? ` toolCallId:${msg.tool_call_id}` : '';
        logger.debug(`  [${idx}] ${msg.role}${toolInfo}${toolCallId} - ${preview}`);
      });
    }

    const stopTrackingReply = this.trackStreamedReply(executionContext.parentCallId);
    // Emit thinking indicator
    this.emitEvent({
      id: this.generateId(),
      type: ActivityEventType.THOUGHT_CHUNK,
      timestamp: Date.now(),
      parentId: executionContext.parentCallId,
      data: { text: 'Thinking...', thinking: true },
    });

    try {
      // Append the volatile context as a trailing ephemeral system-reminder.
      // Keeping the date, todos, and plan-mode banner
      // OUT of msg[0] and at the END of the prompt is what lets the backend reuse
      // its KV cache for the stable system prefix + the entire conversation; only
      // this small trailing block is recomputed each round-trip. It is stripped
      // immediately after the response by removeEphemeralSystemReminders(). The
      // native Ollama transport preserves this position while mapping late
      // system reminders to user continuations for strict model templates.
      if (dynamicContext) {
        const dynamicReminder = createSystemReminder(dynamicContext, false);
        dynamicReminder.metadata = {
          ...dynamicReminder.metadata,
          dynamicReminder: { context: baseDynamicContext, guidance },
        };
        this.conversationManager.addMessage(dynamicReminder);
      }

      // Send to model (includes system-reminder if present).
      // Hand the model client this agent's request signal so an interrupt cancels
      // ONLY this agent's request — never sibling/background agents that share the
      // same underlying client.
      // Last line of defence for the tool_call/tool_result pairing invariant.
      // Every producer funnels through here, so one check covers them all —
      // including ephemeral read results pruned at end of turn, which orphan a
      // tool call during entirely ordinary use.
      this.conversationManager.reconcileToolCalls();

      const providerState = this.conversationManager.getProviderState();
      const requestMessages = () => withoutRoutedImages(
        attachDeferredResults(this.conversationManager.getMessages(), providerState)
      );
      let sentMessages = requestMessages();
      const schemaTokens = this.tokenManager.estimateTokens(JSON.stringify(functions));
      const estimatedRequestTokens = this.tokenManager.estimateRequestTokens(sentMessages, schemaTokens);
      let dynamicMaxTokens = requestOutputLimit(
        this.tokenManager.getContextSize(), estimatedRequestTokens, this.appConfig.max_tokens,
      );

      // When the output budget is tight, a single large tool call (a whole-file
      // write, say) gets cut off at num_predict; the backend discards the
      // incomplete call and the response arrives as truncated text. Warn the
      // model up front so it works in smaller pieces instead of failing and
      // retrying. Ephemeral like the dynamic-context reminder above.
      if (dynamicMaxTokens < TOKEN_MANAGEMENT.LOW_OUTPUT_BUDGET_WARNING_TOKENS) {
        const budgetWarning = createSystemReminder(
          `Output budget notice: this response is limited to roughly ${dynamicMaxTokens} tokens and will be cut off beyond that. Keep it to one focused action. Create large files in multiple smaller pieces (write the first section, then extend it with further edits) rather than emitting one large tool call.`,
          false
        );
        budgetWarning.metadata = { ...(budgetWarning.metadata ?? {}), ephemeral: true };
        this.conversationManager.addMessage(budgetWarning);
        sentMessages = requestMessages();
        dynamicMaxTokens = requestOutputLimit(
          this.tokenManager.getContextSize(),
          this.tokenManager.estimateRequestTokens(sentMessages, schemaTokens),
          this.appConfig.max_tokens,
        );
      }
      // The watchdog stands down until the model produces its first output; a
      // large prompt on a slow backend spends that whole time in prefill with
      // nothing on the wire. The UI reads the same signal to show a pulse rather
      // than a spinner while the request is out.
      this.activityMonitor.beginModelRequest();
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.MODEL_REQUEST_START,
        timestamp: Date.now(),
        parentId: executionContext.parentCallId,
        data: {},
      });

      const requestOptions: SendOptions = {
        functions,
        // Every agent owns a scoped activity stream, so delegated output can be
        // streamed without leaking into the parent's conversation. Keeping
        // delegates streaming also makes long cloud generations observable and
        // lets the activity watchdog distinguish progress from a silent stall.
        stream: this.appConfig.stream_responses,
        // Pass parentCallId for associating thinking events with tool calls
        parentId: executionContext.parentCallId,
        // Route thinking/assistant events to THIS agent's stream. For a sub-agent
        // that is its scoped stream, keeping its reasoning isolated from the main
        // conversation (the shared model client otherwise emits on the root stream).
        activityStream: this.activityStream,
        // Dynamic output token limit based on remaining context
        dynamicMaxTokens,
        signal: this.interruptionManager.beginRequest(),
        retryPolicy: 'foreground',
        providerState,
      };
      try {
        this.lastRequestPreview = this.modelClient.previewRequest(sentMessages, requestOptions);
      } catch (error) {
        // Diagnostics must never make a valid model request fail.
        this.lastRequestPreview = null;
        logger.warn('[AGENT_CONTEXT]', this.instanceId, 'Could not capture request preview:', formatError(error));
      }

      // Freeze calibration inputs before the request: live transport settings or
      // conversation state can change while its response is in flight.
      const estimatedSentPromptTokens = this.tokenManager.estimateMessagesTokens(sentMessages)
        + this.tokenManager.estimateTokens(JSON.stringify(functions));
      const calibrationSample = {
        containsUnestimatedMedia: sentMessages.some(message => (message.images?.length ?? 0) > 0),
        containsReplayedReasoning: this.tokenManager.hasReplayedReasoning(sentMessages),
      };
      const requestStartedAt = Date.now();
      this.promptCacheKeeper.requestStarted(requestStartedAt);
      const response = await this.modelClient.send(sentMessages, requestOptions);
      if (this.thoughtTiming) response.thoughtTiming = this.thoughtTiming;
      if (this.repliedAt) response.repliedAt = this.repliedAt;
      // Keep the cache warm across an idle gap; the exact request is replayed (before the
      // ephemeral reminders are stripped below and with the providerState that was sent).
      if (!response.interrupted && !response.error && !response.nativeCompaction) {
        const { signal: _signal, activityStream: _stream, ...cacheable } = requestOptions;
        if (response.usage?.cacheReadTokens === 0 && response.usage.cacheWriteTokens === 0) {
          this.promptCacheKeeper.disarm();
        } else {
          this.promptCacheKeeper.arm(sentMessages, cacheable, requestStartedAt);
        }
      }

      if (response.providerState) {
        this.conversationManager.setProviderState(response.providerState);
        const checkpoint = this.conversationManager.getCheckpoint();
        if (checkpoint) {
          checkpoint.providerState = structuredClone(response.providerState);
          if (response.nativeCompaction) checkpoint.strategy = 'provider-native';
          this.conversationManager.setCheckpoint(checkpoint);
        }
      }
      if (response.nativeCompaction) this.nativeCompactionPending = true;

      // Calibrate the token estimator against comparable, text-only backend
      // counts. Vision providers include resolution/model-dependent image tokens
      // in prompt usage, while our local estimate intentionally does not inspect
      // or tokenize image payloads. Treating that variable media cost as fixed
      // overhead permanently poisons later text-only budgets after the image has
      // been evicted, and can make a healthy small-context session impossible to
      // continue. A later text-only request will resume calibration normally.
      //
      // Providers with opaque reasoning replay (Anthropic) send their own replay
      // history, not `sentMessages`, so the usage count and our estimate describe
      // different payloads and must not be paired.
      if (response.usage?.promptTokens && !this.modelClient.capabilities?.opaqueReasoningReplay
        && calibrationSample.containsReplayedReasoning
        === this.tokenManager.hasReplayedReasoning(sentMessages)) {
        this.tokenManager.calibrate(estimatedSentPromptTokens, response.usage.promptTokens, calibrationSample);
      }

      // Remove ephemeral system-reminder messages after receiving response
      // These are temporary context hints that should not persist
      const removedCount = this.conversationManager.removeEphemeralSystemReminders();
      if (removedCount > 0) {
        logger.debug('[AGENT_INTERRUPTION]', this.instanceId, 'Removed ephemeral system reminder(s) after LLM response');
      }

      if (response.interrupted && !isRecoverableInterruption(this.interruptionManager.getCause())) this.recordStreamedReply();

      return response;
    } catch (error) {
      // Remove ephemeral system-reminder messages even on error
      // These should not persist in conversation history
      this.conversationManager.removeEphemeralSystemReminders();

      // Emit error event
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.ERROR,
        timestamp: Date.now(),
        data: { error: describeError(error) },
      });

      throw error;
    } finally {
      stopTrackingReply();
      // Whether the request returned, errored, or was aborted, the prefill wait
      // is over: re-arm the watchdog for response processing and the gap before
      // the next request.
      this.activityMonitor.endModelRequest();
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.MODEL_REQUEST_END,
        timestamp: Date.now(),
        parentId: executionContext.parentCallId,
        data: {},
      });
    }
  }

  /** Keep terminal failures inspectable after a delegated agent is released. */
  private recordTurnFailure(failure: string): void {
    const reason = redactSensitiveText(failure);
    const id = this.generateId();
    this.conversationManager.addMessage({
      id, role: 'assistant', content: reason, timestamp: Date.now(),
      metadata: { isError: true, agentName: this.agentName },
    });
    this.turnController.finish('failed', reason, id);
  }

  /**
   * Process LLM response (handles interruptions and delegates to ResponseProcessor)
   *
   * @param response - LLM response
   * @param executionContext - Execution context for this invocation
   * @param isRetry - Whether this is a retry after empty response
   * @returns Final text response
   */
  private async processLLMResponse(
    response: LLMResponse,
    executionContext: AgentExecutionContext,
    isRetry: boolean = false
  ): Promise<string> {
    if (response.interrupted && !this.interruptionManager.isInterrupted()) {
      throw new Error('Model generation stopped without an agent interruption cause');
    }

    if (response.error && !response.partial && !response.tool_call_validation_failed) {
      const reason = response.error_message || response.content || 'Non-retryable model endpoint error';
      this.recordTurnFailure(reason);
      if (!this.config.isDelegatedAgent) {
        await ServiceRegistry.getInstance().get('run_supervisor')?.block(
          response.content || response.error_message || 'Non-retryable model endpoint error'
        );
      }
    }

    // Check for interruption
    if (this.interruptionManager.isInterrupted() || response.interrupted) {
      // Handle interjection vs cancellation
      const cause = this.interruptionManager.getCause();
      if (cause?.kind === 'user_interjection') {
        // Preserve partial response if we have content
        this.prepareInterjectionContinuation();

        // Resume with continuation call
        logger.debug('[AGENT_INTERJECTION]', this.instanceId, 'Processing interjection, continuing...');
        const continuationResponse = await this.getLLMResponse(executionContext);

        // Emit the full response from the continuation if present
        // This ensures the response is visible even for subagents
        const responseContent = continuationResponse.content?.trim();
        if (responseContent) {
          logger.debug('[AGENT_INTERJECTION]', this.instanceId, 'Interjection response:', responseContent.substring(0, 100));

          this.emitEvent({
            id: this.generateId(),
            type: ActivityEventType.INTERJECTION_ACKNOWLEDGMENT,
            timestamp: Date.now(),
            parentId: executionContext.parentCallId, // Use from execution context
            data: {
              acknowledgment: responseContent,
              agentType: this.agentName || (this.config.isDelegatedAgent ? 'agent' : 'main'),
            },
          });
        }

        return await this.processLLMResponse(continuationResponse, executionContext);
      } else {
        // Internal detection stopped generation so it can be continued cleanly.
        if (isRecoverableInterruption(cause)) {
          return await this.continueAfterRecovery(cause, executionContext);
        }

        logger.debug('[AGENT]', this.instanceId, 'Returning USER_FACING_INTERRUPTION (regular cancel after timeout)');
        return this.endInterrupted(PERMISSION_MESSAGES.USER_FACING_INTERRUPTION, { cause: cause?.kind });
      }
    }

    // Delegate to ResponseProcessor for remaining logic
    const context = this.buildResponseContext(executionContext);
    const result = await this.responseProcessor.processLLMResponse(response, context, isRetry);

    // Stop activity monitoring immediately after getting result
    // This prevents race conditions where the watchdog timer fires after ResponseProcessor
    // completes but before the interruption check below, which would replace valid responses
    // with "Interrupted" message. Legitimate timeouts that occur DURING ResponseProcessor
    // execution are still caught because the interruption flag is already set.
    this.stopActivityMonitoring();

    // Check if an interruption happened during ResponseProcessor execution
    // This handles interjections that occur during tool execution or continuation logic
    if (this.interruptionManager.isInterrupted()) {
      const interruptionCause = this.interruptionManager.getCause();

      if (interruptionCause?.kind === 'user_interjection') {
        this.prepareInterjectionContinuation();

        // Resume with continuation call
        logger.debug('[AGENT_INTERJECTION]', this.instanceId, 'Processing interjection after ResponseProcessor, continuing...');
        const continuationResponse = await this.getLLMResponse(executionContext);

        // Process continuation
        return await this.processLLMResponse(continuationResponse, executionContext);
      } else if (isRecoverableInterruption(interruptionCause)) {
        return await this.continueAfterRecovery(interruptionCause, executionContext);
      } else {
        logger.debug('[AGENT]', this.instanceId, 'Returning USER_FACING_INTERRUPTION (interrupted after ResponseProcessor)');
        return this.endInterrupted(PERMISSION_MESSAGES.USER_FACING_INTERRUPTION, { cause: interruptionCause?.kind });
      }
    }

    if (context.getTerminalResponse?.() !== undefined) return result;

    if (!this.config.isDelegatedAgent && result.trim()) {
      const registry = ServiceRegistry.getInstance();
      const supervisor = registry.get('run_supervisor');
      const policy = registry.get('run_policy_manager')?.getPolicy();
      const todoBaseline = new Set(this.invocationState.todoBaselineIds);
      const unfinishedTodos = registry.get('todo_manager')
        ?.getTodos()
        .filter(todo => todo.status !== 'completed' && !todoBaseline.has(todo.id)) ?? [];
      const decision = decideContinuation({
        durableObjective: policy?.completion === 'durable_objective' && supervisor?.isRunning(),
        unfinishedWork: unfinishedTodos.length > 0
          && this.invocationState.unfinishedWorkContinuations < AGENT_CONFIG.MAX_UNFINISHED_WORK_CONTINUATIONS,
      });
      if (supervisor && decision === 'objective') {
        await supervisor.recordProgress(result);
        this.conversationManager.addMessage(createActiveObjectiveReminder(supervisor.getActiveRun()!));
        const continuation = await this.getLLMResponse(executionContext);
        return await this.processLLMResponse(continuation, executionContext);
      }
      if (decision === 'unfinished_work') {
        this.invocationState.unfinishedWorkContinuations++;
        this.conversationManager.addMessage(createSystemReminder(
          'This turn still has unfinished todos, so a progress update alone does not finish the work. Continue with the next concrete tool call. If the work is actually complete, reconcile the todo statuses first. If no safe path remains without user input, state the concrete blocker and the decision or information needed.',
          false
        ));
        const continuation = await this.getLLMResponse(executionContext);
        return await this.processLLMResponse(continuation, executionContext);
      }
    }

    return result;
  }

  /**
   * Snapshot todo identity at an instruction boundary. Existing todos remain
   * visible as context, but only a todo list the model creates/reconciles after
   * this boundary may force automatic continuation of the current turn.
   */
  private captureTodoBaseline(): void {
    if (this.config.isDelegatedAgent) {
      this.invocationState.todoBaselineIds = [];
      return;
    }
    this.invocationState.todoBaselineIds = ServiceRegistry.getInstance()
      .get('todo_manager')
      ?.getTodos()
      .map(todo => todo.id) ?? [];
  }

  private async continueAfterRecovery(
    cause: RecoverableInterruptionCause,
    executionContext: AgentExecutionContext
  ): Promise<string> {
    if (this.invocationState.recoveryAttempts >= AGENT_CONFIG.MAX_AUTOMATIC_RECOVERY_ATTEMPTS) {
      const message =
        `I stopped because model generation repeatedly made no concrete progress after ` +
        `${AGENT_CONFIG.MAX_AUTOMATIC_RECOVERY_ATTEMPTS} automatic recovery attempt. ` +
        `The task may be incomplete. Last detected condition: ${cause.reason}`;
      logger.warn('[AGENT_RECOVERY]', this.instanceId, message);

      this.interruptionManager.reset();
      this.stopActivityMonitoring();
      this.loopDetector.resetTextDetectors();

      if (this.config.isDelegatedAgent) {
        throw new Error(message);
      }

      const assistantMessage: Message = {
        role: 'assistant',
        content: message,
        timestamp: Date.now(),
        metadata: { agentName: this.agentName },
      };
      this.conversationManager.addMessage(assistantMessage);
      // Recovery exhaustion is still an assistant completion. Route it through
      // the same activity contract as ordinary model text so terminal and other
      // clients cannot silently appear to stall.
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.ASSISTANT_MESSAGE_COMPLETE,
        timestamp: assistantMessage.timestamp,
        parentId: executionContext.parentCallId,
        data: {
          message: assistantMessage,
          content: assistantMessage.content,
        },
      });

      await ServiceRegistry.getInstance().get('run_supervisor')?.block(message);
      return message;
    }

    this.invocationState.recoveryAttempts++;
    this.invocationState.recoverySuccessStreak = 0;
    logger.debug(
      '[AGENT_RECOVERY]',
      this.instanceId,
      `${cause.kind}: ${cause.reason} (attempt ${this.invocationState.recoveryAttempts})`
    );

    await this.checkAutoCompaction();

    const continuationPrompt = cause.kind === 'activity_timeout'
      ? createActivityTimeoutContinuationReminder()
      : cause.kind === 'response_loop'
        ? createResponseLoopContinuationReminder(cause.reason)
        : cause.kind === 'tool_loop'
          ? createToolLoopContinuationReminder(cause.reason)
          : createThinkingLoopContinuationReminder(cause.reason);
    this.conversationManager.addMessage(continuationPrompt);

    this.interruptionManager.reset();
    this.invocationState.requestInProgress = true;
    this.startActivityMonitoring();
    this.loopDetector.resetTextDetectors();

    const continuationResponse = await this.getLLMResponse(executionContext);
    return await this.processLLMResponse(continuationResponse, executionContext);
  }

  /**
   * Build response context for ResponseProcessor
   * Contains callbacks and state needed for response processing
   * @param executionContext - Execution context for this invocation
   */
  private getBudgetStopMessage(): string {
    const reason = this.turnController.snapshot().terminationReason;
    return reason === 'no_progress'
      ? 'I stopped because repeated continuation attempts produced no new successful tool evidence. The task is incomplete; a different approach or additional direction is needed.'
      : `I stopped because this turn reached its ${reason === 'tool_budget' ? 'tool-call' : 'model-call'} safety budget. The task may be incomplete; review the completed work before continuing.`;
  }

  private buildResponseContext(executionContext: AgentExecutionContext): ResponseContext {
    const registry = ServiceRegistry.getInstance();
    const supervisor = !this.config.isDelegatedAgent
      && registry.get('run_policy_manager')?.getPolicy().completion === 'durable_objective'
      ? registry.get('run_supervisor') : undefined;
    const runId = supervisor?.getActiveRun()?.runId;
    return {
      getTerminalResponse: () => {
        if (this.turnController.isBudgetExhausted()) return this.getBudgetStopMessage();
        const run = supervisor?.getActiveRun();
        if (!runId || run?.runId !== runId) return undefined;
        const outcome = run.outcome;
        switch (outcome?.kind) {
          case 'completed': return outcome.summary;
          case 'blocked':
          case 'cancelled': return outcome.reason;
          case 'failed': return outcome.error;
          default: return undefined;
        }
      },
      instanceId: this.instanceId,
      isDelegatedAgent: this.config.isDelegatedAgent || false,
      parentCallId: executionContext.parentCallId, // Use from execution context, not config
      baseAgentPrompt: this.config.baseAgentPrompt,
      agentName: this.agentName, // Agent name identifier from config.agentType
      generateId: () => this.generateId(),
      autoSaveSession: () => this.autoSaveSession(),
      getLLMResponse: () => this.getLLMResponse(executionContext),
      waitForApprovals: () => this.resumeApprovals(true),
      executeToolCalls: async (toolCalls, cycles) => {
        // The no-progress watchdog protects model generation, not legitimate
        // long-running tools (builds, tests, foreground commands, permission
        // waits). Pause it for the complete tool batch and resume afterward.
        this.pauseActivityMonitoring();
        let completed = false;
        // Execute tool calls via orchestrator
        // Permission denied errors need special handling by Agent.ts
        try {
          const results = await this.toolOrchestrator.executeToolCalls(toolCalls, cycles);

          // Note: Exploratory tool tracking is handled inside ToolOrchestrator

          completed = true;
          return results;
        } catch (error) {
          // Check if this is a permission denied error that triggered interruption
          if (isPermissionDeniedError(error)) {
            logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Permission denied during tool execution - adding tool results before interruption');

            // Answer only the calls still unanswered. Sequential execution
            // appends each result as it completes, so an earlier tool in the
            // batch may already have one; appending a second result for the same
            // id would corrupt tool_call/result pairing.
            const added = this.conversationManager.addMissingToolResults(
              toolCalls,
              PERMISSION_DENIED_TOOL_RESULT,
              'permission_denied'
            );

            logger.debug('[AGENT_CONTEXT]', this.instanceId, `Added ${added} permission denial tool result(s). Total messages now:`, this.conversationManager.getMessageCount());

            // Save session with permission denial context
            this.autoSaveSession();
          }

          // Re-throw to propagate to Agent.ts error handler
          throw error;
        } finally {
          this.resumeActivityMonitoring(completed);
        }
      },
      detectCycles: (toolCalls) => this.loopDetector.detectCycles(toolCalls),
      detectRecordedFailures: (toolCalls) => this.loopDetector.detectRecordedFailures(toolCalls),
      recordToolCalls: (toolCalls, results) => {
        const completed = toolCalls.filter((_, i) => !isApprovalDelay(results?.[i]?.error_type));
        if (completed.length) this.loopDetector.recordToolCalls(completed, results?.filter(r => !isApprovalDelay(r.error_type)));
        this.turnController.recordToolCalls(toolCalls.length);
        const hasSuccessfulResult = results?.map((result, index) => {
          if (!result.success) return false;
          const call = toolCalls[index];
          const fingerprint = createHash('sha256').update(JSON.stringify({
            tool: call?.function.name, arguments: call?.function.arguments,
            content: result.content ?? result.result ?? result.output ?? '',
          })).digest('hex');
          return this.turnController.recordProgress(fingerprint);
        }).some(Boolean) === true;
        if (hasSuccessfulResult) {
          this.invocationState.unfinishedWorkContinuations = 0;
        }

        // Do not let one unrelated success (or a mixed batch containing a
        // failure) replenish bounded recovery. Sustained successful batches
        // are evidence that the prior loop was actually escaped.
        if (this.invocationState.recoveryAttempts > 0) {
          const wholeBatchSucceeded = hasSuccessfulResult && results !== undefined
            && results.length > 0
            && results.every(result => result.success === true);
          this.invocationState.recoverySuccessStreak = wholeBatchSucceeded
            ? this.invocationState.recoverySuccessStreak + 1
            : 0;
          if (this.invocationState.recoverySuccessStreak
            >= AGENT_CONFIG.RECOVERY_SUCCESS_BATCHES_TO_REPLENISH) {
            this.invocationState.recoveryAttempts = 0;
            this.invocationState.recoverySuccessStreak = 0;
          }
        }
        // Increment checkpoint counters after successful tool execution
        this.checkpointTracker.incrementToolCalls(toolCalls.length);
      },
      interruptForToolLoop: (reason) => this.interruptForRecovery(
        '[TOOL_LOOP]',
        { kind: 'tool_loop', reason }
      ),
      clearCurrentTurn: () => this.toolManager.clearCurrentTurn(this.instanceId),
      startToolExecution: () => this.startToolExecution(),
      cleanupEphemeralMessages: () => this.cleanupEphemeralMessages(),
      ensureContextRoom: async () => {
        await this.checkAutoCompaction();
      },
      reclaimContext: async () => {
        await this.compactCurrentConversation({ trigger: 'automatic', phase: 'mid-turn' });
      },
    };
  }

  getTurnSnapshot(): TurnSnapshot {
    return this.turnController.snapshot();
  }

  /**
   * Clean up ephemeral messages from conversation history
   * Called after assistant provides final text response for a turn
   * Removes all messages marked as ephemeral
   */
  private cleanupEphemeralMessages(): void {
    const removedCount = this.conversationManager.cleanupEphemeralMessages();

    if (removedCount > 0) {
      logger.debug('[AGENT_EPHEMERAL]', this.instanceId,
        `Cleaned up ${removedCount} ephemeral message(s)`);

      // Update token count after cleanup
      this.tokenManager.updateTokenCount(this.conversationManager.getMessages());

      // Auto-save after cleanup
      this.autoSaveSession();
    }
  }


  /**
   * Auto-save session to disk (messages and todos)
   * Delegates to SessionPersistence
   */
  private async autoSaveSession(): Promise<void> {
    await this.sessionPersistence.autoSave();
  }

  /**
   * Add a message to conversation history
   *
   * @param message - Message to add
   */
  addMessage(message: Message): void {
    // Thin pass-through: the bookkeeping hangs off ConversationManager itself
    // (see onMessageAdded), so the 26 places that append directly through the
    // manager get it too.
    this.conversationManager.addMessage(this.vision.enqueue(message, this.appConfig));
  }

  /** Add messages that belong together, at a point where they cannot come between a call and its result. */
  recordTogether(messages: readonly Message[]): Promise<void> {
    const recorded = this.conversationOperations.enqueue(async () => messages.forEach(message => this.addMessage(message)));
    if (!this.turnAdmissionActive) void this.conversationOperations.drain().finally(() => this.sessionRuntime?.refresh());
    return recorded;
  }

  /**
   * Keep token accounting, the context-usage event, and autosave in step with
   * every appended message, whoever appended it.
   *
   * Registered on ConversationManager rather than performed in `addMessage`
   * because Agent and ResponseProcessor append 26 messages directly through the
   * manager. Were those writes to skip this, the token count the auto-compaction
   * threshold reads would drift until the next full recount.
   */
  private onMessageAdded(message: Message): void {
    if (!isMarkRecord(message)) {
      // Incremental: O(1) rather than re-counting the whole conversation.
      this.tokenManager.addMessageTokens(message);

      const contextUsage = this.tokenManager.getContextUsagePercentage();
      this.emitEvent({
        id: this.generateId(),
        type: ActivityEventType.CONTEXT_USAGE_UPDATE,
        timestamp: Date.now(),
        data: {
          contextUsage,
          // Include parentCallId for delegated agents so UI can update the tool call
          parentCallId: this.config.isDelegatedAgent ? this.activeExecutionContext.parentCallId : undefined,
        },
      });
    }

    this.emitEvent({
      id: this.generateId(),
      type: ActivityEventType.CONVERSATION_MESSAGE_ADDED,
      timestamp: Date.now(),
      data: { message },
    });

    const toolInfo = message.tool_calls ? ` toolCalls:${message.tool_calls.length}` : '';
    const toolCallId = message.tool_call_id ? ` toolCallId:${message.tool_call_id}` : '';
    const toolName = message.name ? ` name:${message.name}` : '';
    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Message added:', message.role, toolInfo, toolCallId, toolName, '- Total messages:', this.conversationManager.getMessageCount());

    this.autoSaveSession();
  }

  /** Frontend-neutral control and observation for this conversation owner. */
  getSession(): SessionRuntime {
    this.sessionRuntime ??= new SessionRuntime({
      view: this.conversationView,
      input: this.inputQueue,
      isProcessing: () => this.isProcessing(),
      isInterruptible: () => this.isInterruptible(),
      steer: text => {
        if (!this.canAcceptSteering()) return false;
        this.addUserInterjection(text);
        this.interrupt({ kind: 'user_interjection' });
        return true;
      },
      execute: (text, images) => this.sendMessage(text, undefined, images),
      cancel: () => this.interrupt({ kind: 'user_cancel' }),
      resume: state => this.loadConversationState(state.messages, state.transcript ?? state.messages,
        state.checkpoint ?? null, state.providerState, state.canonicalMessages),
      close: () => this.cleanup(),
    });
    return this.sessionRuntime;
  }


  getInputQueue(): ConversationInputQueue {
    return this.inputQueue;
  }

  getConversationView(): ConversationViewStore {
    return this.conversationView;
  }

  getMessages(): readonly Message[] {
    return this.conversationManager.getTranscript().filter(message => message.role !== 'system');
  }

  /** Model-facing active window; unlike getMessages(), this may be compacted. */
  getContextMessages(): readonly Message[] {
    return this.conversationManager.getMessages();
  }

  /** What the user can read again: the messages and the marks between them. */
  getTranscript(): readonly Message[] {
    return this.conversationManager.getTranscript();
  }

  /**
   * Set messages (used for compaction, rewind, and session loading)
   * @param messages - New message array to replace current messages
   */
  setMessages(messages: Message[]): void {
    // Ensure all messages have IDs
    this.conversationManager.setMessages(messages.map(msg => ({
      ...msg,
      id: msg.id || generateMessageId(),
    })));

    // Note: We do NOT extract initialUserPrompt from restored messages
    // It will be set by the next sendMessage() call with the current turn's prompt
    // Checkpoint tracking is per-turn only, not based on historical messages

    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Messages set, count:', this.conversationManager.getMessageCount());
  }

  /** Clear the root conversation and durably remove its persisted transcript. */
  async clearConversation(): Promise<void> {
    const systemMessage = this.conversationManager.getSystemMessage();
    const nextMessages = systemMessage ? [systemMessage] : [];
    const nextProviderState = { kind: 'chat' } as const;
    const persisted = await this.sessionPersistence.replaceConversation(
      nextMessages,
      [],
      nextProviderState,
    );
    if (!persisted) {
      throw new Error('Could not persist cleared conversation; no history was changed');
    }

    this.conversationManager.setMessages(nextMessages);
    this.conversationManager.setCheckpoint(null);
    this.conversationManager.setProviderState(nextProviderState);
    this.tokenManager.resetContextTracking(nextMessages);
  }

  /** Restore independently persisted transcript, active window, and checkpoint. */
  loadConversationState(
    messages: Message[],
    transcript: Message[],
    checkpoint: import('./compaction/types.js').ConversationCheckpointV1 | null,
    providerState: import('./compaction/types.js').ProviderCheckpointState = checkpoint?.providerState ?? { kind: 'chat' },
    canonicalMessages: Message[] = [],
  ): void {
    const safeCheckpoint = checkpoint ? structuredClone(checkpoint) : null;
    let safeProviderState = structuredClone(providerState);
    const replayProvider = safeProviderState.kind === 'chat'
      ? undefined
      : safeProviderState.provider ?? safeCheckpoint?.provider;
    const replayModel = safeProviderState.kind === 'chat'
      ? undefined
      : safeProviderState.model ?? safeCheckpoint?.model;
    if (safeProviderState.kind !== 'chat'
      && (replayProvider !== this.modelClient.providerId
        || replayModel !== this.modelClient.modelName)) {
      logger.warn(
        '[COMPACTION] Ignoring provider-native replay state because the resumed provider/model differs; using the portable semantic checkpoint.',
      );
      safeProviderState = { kind: 'chat' };
      if (safeCheckpoint) {
        safeCheckpoint.providerState = { kind: 'chat' };
        safeCheckpoint.strategy = safeCheckpoint.portability === 'extractive'
          ? 'local-extractive'
          : 'local-structured';
      }
    }
    this.conversationManager.loadConversation(
      messages,
      transcript,
      safeCheckpoint,
      safeProviderState,
      canonicalMessages,
    );
    this.agentCompactor.synchronizeCheckpointState();
    this.tokenManager.updateTokenCount(this.conversationManager.getMessages());
  }

  /**
   * Inject project memory about the current user message as a background-context
   * system reminder. It stays in the conversation, so later turns can still use
   * it and the request prefix stays append-only; what is there already is never
   * repeated. Compaction drops it, after which it can be recalled again.
   *
   * Main agent only (the memory tool is hidden from sub-agents anyway). Skipped
   * when context is already tight — memory is frequently used with local models,
   * so this must not crowd a small window. MemoryService enforces strict caps and
   * returns null when nothing is relevant enough to surface.
   */
  private async injectRelevantMemory(message: string): Promise<void> {
    try {
      // Match the index-injection gate (skills/index disappear at the same ceiling);
      // auto-recall is heavier, so it should never outlive the index it elaborates on.
      if (
        this.tokenManager &&
        typeof this.tokenManager.getContextUsagePercentage === 'function' &&
        this.tokenManager.getContextUsagePercentage() >= CONTEXT_THRESHOLDS.INJECTION_CEILING
      ) {
        return;
      }

      const memoryService = ServiceRegistry.getInstance().get('memory_service');
      if (!memoryService || typeof memoryService.getAutoRecallContext !== 'function') {
        return;
      }

      const inContext = this.conversationManager.getMessages().flatMap(({ metadata }) => metadata?.recalledMemories ?? []);
      const recall = await memoryService.getAutoRecallContext(message, inContext);
      if (!recall) {
        return;
      }

      const reminder = createSystemReminder(recall.text, true);
      reminder.metadata = { ...reminder.metadata, recalledMemories: recall.memories };
      this.conversationManager.addMessage(reminder);
      logger.debug('[AGENT_MEMORY]', this.instanceId, 'Injected relevant memory recall');
    } catch (error) {
      logger.warn('[AGENT_MEMORY] Failed to inject memory recall:', formatError(error));
    }
  }

  /**
   * Advertise deferred tools in a durable message, re-emitted only when the
   * catalogue content changes.
   *
   * The catalogue must NOT ride in the per-turn ephemeral dynamic-context
   * reminder: an append/strip cycle is a mid-sequence edit, and backend
   * prefix caches (measured on the Ollama MLX runner) forfeit KV reuse for
   * everything after an edit point — with reusable KV additionally trailing
   * one request behind the match point, costing roughly two turns of
   * re-prefill per edit. Append-only requests cache near-perfectly, so the
   * catalogue is appended durably and never stripped.
   *
   * When tools become deferred later, only those are appended. Entries for
   * tools since loaded are left in place: removing one would be another
   * mid-sequence edit, and loading an already-loaded tool is a no-op.
   * Compaction folds old copies into the
   * checkpoint; the scan below then re-emits on the next turn, which costs
   * nothing extra since compaction turns re-prefill the window anyway.
   */
  private ensureDeferredToolCatalogueMessage(): void {
    const reminder = deferredToolCatalogueMessage(this.conversationManager.getMessages(), this.deferredTools);
    if (reminder) this.conversationManager.addMessage(reminder);
  }

  /**
   * Remove ephemeral system reminder messages
   *
   * Used to clean up ephemeral reminders after session restore.
   *
   * @returns Number of messages affected
   */
  removeEphemeralSystemReminders(): number {
    return this.conversationManager.removeEphemeralSystemReminders();
  }

  /**
   * Clean up stale persistent reminders older than specified age
   *
   * This is a defensive mechanism to prevent persistent reminder accumulation.
   *
   * @param maxAge - Maximum age in milliseconds (default: 30 minutes)
   * @returns Number of stale persistent reminders removed
   */
  cleanupStaleReminders(maxAge?: number): number {
    return this.conversationManager.cleanupStaleReminders(maxAge);
  }

  /**
   * Compact, apply, verify, emit UI events, and persist the active conversation.
   * Used by manual /compact so it shares the same mutation path as auto-compaction.
   */
  async compactCurrentConversation(options: CompactionOptions = {}): Promise<AppliedCompactionResult> {
    const result = await this.runCompactionTransaction(signal => this.agentCompactor.compactAndApply({
      instanceId: this.instanceId,
      isDelegatedAgent: this.config.isDelegatedAgent || false,
      generateId: () => this.generateId(),
      parentCallId: this.activeExecutionContext.parentCallId,
      signal,
      functions: this.lastRequestFunctions,
      modelMaxOutput: this.appConfig.max_tokens,
      phase: options.phase ?? 'manual',
    }, {
      trigger: 'manual',
      phase: 'manual',
      ...options,
    }));

    this.promptCacheKeeper.disarm(); // the compacted prefix differs from the cached one
    await this.autoSaveSession();
    return result;
  }

  /** External requests wait for the turn owner; internal compaction is already owned. */
  requestCompaction(options: CompactionOptions = {}): Promise<AppliedCompactionResult> {
    if (this.closing) return Promise.reject(new Error('Agent is closing and cannot admit compaction'));
    const snapshot = structuredClone(options);
    // Between turns nothing else retires the interruption of an earlier compaction.
    if (!this.isInterruptible()) this.interruptionManager.reset();
    const operation = this.conversationOperations.enqueue(() => this.compactCurrentConversation(snapshot));
    if (!this.turnAdmissionActive) void this.conversationOperations.drain().finally(() => this.sessionRuntime?.refresh());
    return operation;
  }

  /** Mirror provider-triggered same-response compaction into the durable local window. */
  private async adoptPendingNativeCompaction(): Promise<void> {
    if (!this.nativeCompactionPending) return;
    const providerState = this.conversationManager.getProviderState();
    if (providerState.kind === 'chat') {
      this.nativeCompactionPending = false;
      return;
    }
    try {
      await this.agentCompactor.compactAndApply({
        instanceId: this.instanceId,
        isDelegatedAgent: this.config.isDelegatedAgent || false,
        generateId: () => this.generateId(),
        parentCallId: this.activeExecutionContext.parentCallId,
        signal: this.interruptionManager.beginRequest(),
        functions: this.lastRequestFunctions,
        modelMaxOutput: this.appConfig.max_tokens,
        phase: 'post-turn',
      }, {
        trigger: 'automatic',
        phase: 'post-turn',
        providerStateOverride: providerState,
      });
      this.nativeCompactionPending = false;
      this.promptCacheKeeper.disarm();
    } catch (error) {
      // The provider state remains valid and will be retried after a later turn.
      logger.warn('[COMPACTION] Could not mirror provider compaction into the local checkpoint yet:', error);
    }
  }

  /**
   * Rewind conversation to a specific user message
   *
   * Truncates the conversation history to just before the selected user message.
   * The selected message will be available for editing and re-submission.
   *
   * @param userMessageIndex - Index of the user message in the filtered user messages array
   * @param files - What became of the files, for the mark that stays in the conversation
   * @returns The content of the target message for pre-filling the input
   */
  async rewindToMessage(userMessageIndex: number, files?: Omit<Extract<ConversationMark, { kind: 'rewind' }>, 'kind'>): Promise<string> {
    const transcript = this.conversationManager.getTranscript();
    const userMessages = transcript.filter(m => m.role === 'user');

    if (userMessageIndex < 0 || userMessageIndex >= userMessages.length) {
      throw new Error(`Invalid message index: ${userMessageIndex}. Must be between 0 and ${userMessages.length - 1}`);
    }

    // Get the target user message
    const targetMessage = userMessages[userMessageIndex];
    if (!targetMessage) {
      throw new Error(`Target message at index ${userMessageIndex} not found`);
    }

    const cutoffIndex = transcript.indexOf(targetMessage);

    if (cutoffIndex === -1) {
      throw new Error('Target message not found in conversation history');
    }

    const systemMessage = this.conversationManager.getSystemMessage()?.role === 'system' ? this.conversationManager.getSystemMessage() : null;
    const kept = transcript.slice(0, cutoffIndex);
    // Only the last of several rewinds to the same place is news.
    while (kept.length && marksOf(kept.at(-1)!)[0]?.kind === 'rewind') kept.pop();
    const calls = new Set(kept.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
    const ends = transcript.slice(cutoffIndex).filter(message =>
      marksOf(message).some(mark => mark.kind === 'task' && calls.has(mark.callId)));
    const nextTranscript = [...kept, ...ends.filter(isMarkRecord), markRecord({ kind: 'rewind', ...files })];
    const truncatedMessages = kept.filter(message => !isMarkRecord(message));
    const nextMessages = systemMessage ? [systemMessage, ...truncatedMessages] : truncatedMessages;
    const nextProviderState = { kind: 'chat' } as const;

    // Persist the replacement before installing it in memory. Session
    // auto-save is append-oriented and cannot represent transcript truncation;
    // without this durable replacement, resume resurrects the rewound turn.
    const persisted = await this.sessionPersistence.replaceConversation(
      nextMessages,
      nextTranscript,
      nextProviderState,
      targetMessage.id,
    );
    if (!persisted) {
      throw new Error('Could not persist rewound conversation; no history was changed');
    }

    this.conversationManager.loadConversation(nextMessages, nextTranscript);

    // Recalculate token count after rewind
    this.tokenManager.updateTokenCount(this.conversationManager.getMessages());

    logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Rewound to message', userMessageIndex, '- Total messages now:', this.conversationManager.getMessageCount());

    // Keep hook-added context out of the editable input.
    return targetMessage.metadata?.submittedContent ?? targetMessage.content;
  }

  /**
   * Check if a request is currently in progress
   */
  isRequestInProgress(): boolean {
    return this.turnAdmissionActive;
  }

  /**
   * Check whether the current complete request exceeds its safe input budget.
   */
  private async checkAutoCompaction(
    functions?: readonly FunctionDefinition[],
    dynamicContext?: string
  ): Promise<void> {
    const compacted = await this.runCompactionTransaction(async (signal, checkpointRequired) => {
      const lastRole = this.conversationManager.getLastMessage()?.role;
      const phase = lastRole === 'user' ? 'pre-turn' : 'mid-turn';
      this.publishContextBudget(functions, dynamicContext);
      const context = {
        instanceId: this.instanceId,
        isDelegatedAgent: this.config.isDelegatedAgent || false,
        generateId: () => this.generateId(),
        parentCallId: this.activeExecutionContext.parentCallId,
        signal,
        functions,
        dynamicContext,
        modelMaxOutput: this.appConfig.max_tokens,
        phase,
      } as const;
      if (checkpointRequired) {
        await this.agentCompactor.compactAndApply(context, { trigger: 'automatic', phase });
        return true;
      }
      return this.agentCompactor.checkAndPerformAutoCompaction(context);
    });

    if (compacted) {
      this.promptCacheKeeper.disarm(); // the compacted prefix differs from the cached one
      // Reclaim changed the conversation; tools must see the post-reclaim budget.
      this.publishContextBudget(functions, dynamicContext);
      await this.autoSaveSession();
    }
  }

  /** Shared interruption and watchdog policy for every compaction entry point. */
  private async runCompactionTransaction<T>(
    attempt: (signal: AbortSignal, checkpointRequired: boolean) => Promise<T>,
  ): Promise<T> {
    let checkpointRequired = false;
    // Semantic reduction is its own model request with an independent deadline
    // and the owner's abort signal. The foreground no-progress watchdog cannot
    // observe its non-streaming output; leaving it armed would abort healthy
    // reducers at the foreground timeout before their own bound expires.
    const watchdogWasActive = this.activityMonitor.isActive();
    let completed = false;
    if (watchdogWasActive) this.pauseActivityMonitoring();

    try {
      // An interjection is appended to ConversationManager before it aborts the
      // current request. If that request is an auxiliary compaction transaction,
      // retry from a fresh snapshot so the queued message becomes part of the
      // checkpoint instead of escaping through the outer hard-cancel path. This
      // also handles several interjections arriving across successive attempts.
      // Once checkpoint reduction has started, the transaction is sticky: its
      // preliminary eviction may move the next budget estimate just below the
      // trigger, but that must not turn an interrupted checkpoint into a no-op.
      while (true) {
        const signal = this.interruptionManager.beginRequest();
        try {
          const result = await attempt(signal, checkpointRequired);
          completed = true;
          return result;
        } catch (error) {
          if (!signal.aborted || this.interruptionManager.getCause()?.kind !== 'user_interjection') throw error;
          logger.debug(
            '[AGENT_COMPACTION]',
            this.instanceId,
            'Compaction interrupted by queued user input; retrying from updated conversation',
          );
          checkpointRequired = true;
          this.interruptionManager.reset();
        }
      }
    } finally {
      if (watchdogWasActive) this.resumeActivityMonitoring(completed);
    }
  }

  /** Follow the reply's visible text until the request ends. */
  private trackStreamedReply(parentId: string | undefined): () => void {
    const clock = new ThinkingClock();
    const forget = () => {
      this.streamedReply = '';
      this.thoughtTiming = undefined;
      this.repliedAt = undefined;
      clock.clearAll();
    };
    forget();
    const isOwn = (owner?: string) => !owner || owner === parentId || owner === this.activityStream.getParentId();
    const stops = [
      this.activityStream.subscribe(ActivityEventType.ASSISTANT_CHUNK, ({ data, timestamp }) => {
        if (!data?.chunk) return;
        this.repliedAt ??= timestamp;
        this.streamedReply += data.chunk;
      }),
      this.activityStream.subscribe(ActivityEventType.MODEL_STREAM_RESET, forget),
      this.activityStream.subscribe(ActivityEventType.THOUGHT_CHUNK, ({ data, parentId: owner, timestamp }) => {
        if (!isOwn(owner)) return;
        if (data?.thinking === true) clock.markRequestSent('reply', timestamp);
        else if (data?.chunk) clock.markReasoningToken('reply', timestamp);
      }),
      this.activityStream.subscribe(ActivityEventType.THOUGHT_COMPLETE, ({ data, parentId: owner, timestamp }) => {
        if (isOwn(owner) && data?.thinking) this.thoughtTiming = { thinkingStartTime: clock.resolveStart('reply'), thinkingEndTime: timestamp };
      }),
    ];
    return () => {
      for (const stop of stops) stop();
      forget();
    };
  }

  /**
   * Keep what the user had read when they stopped or redirected a reply. Its
   * tool calls never ran and nothing will answer them, so they are left out.
   */
  private recordStreamedReply(): void {
    const content = this.streamedReply;
    this.streamedReply = '';
    if (!content.trim()) return;
    this.conversationManager.addMessage({
      role: 'assistant',
      content,
      ...this.thoughtTiming,
      timestamp: this.repliedAt ?? Date.now(),
      metadata: { partial: true, agentName: this.agentName },
    });
  }

  /**
   * Itemise the input budget for diagnostics: what is fixed cost, what is left
   * for conversation, and how the post-reclaim domain is divided.
   */
  private describeContextBudget(): Record<string, number | string> | null {
    const snapshot = ServiceRegistry.getInstance()
      .get('context_budget')?.get(this.instanceId);
    if (!snapshot) return null;
    const schemaTokens = this.lastRequestFunctions
      ? this.tokenManager.estimateTokens(JSON.stringify(this.lastRequestFunctions))
      : 0;
    const systemTokens = this.tokenManager.estimateMessageTokens(
      this.conversationManager.getSystemMessage() ?? { role: 'system', content: '' },
    );
    const calibration = this.tokenManager.getCalibrationOverhead();
    return {
      triggerBudget: snapshot.triggerBudget,
      fixedOverhead: snapshot.fixedOverhead,
      fixedOverheadPercent: Math.round((snapshot.fixedOverhead / Math.max(1, snapshot.triggerBudget)) * 100),
      overheadSystemPrompt: systemTokens,
      overheadToolSchemas: schemaTokens,
      overheadCalibration: calibration,
      overheadDynamicContext: Math.max(
        0,
        snapshot.fixedOverhead - systemTokens - schemaTokens - calibration,
      ),
      usableBudget: snapshot.usableBudget,
      domainBudget: snapshot.domainBudget,
      retainedTailBudget: snapshot.retainedTailBudget,
      checkpointBudget: snapshot.checkpointBudget,
      maxToolResultTokens: snapshot.maxToolResultTokens,
      maxToolBatchTokens: snapshot.maxToolBatchTokens,
    };
  }

  /**
   * Publish this agent's input budget so tools can size their output against
   * the space actually available for conversation. Only the agent knows its
   * own fixed overhead (system prompt + tool schemas + dynamic context).
   */
  private publishContextBudget(
    functions?: readonly FunctionDefinition[],
    dynamicContext?: string
  ): void {
    try {
      const budgets = ServiceRegistry.getInstance().get('context_budget');
      if (!budgets) return;
      budgets.publish(this.instanceId, this.agentCompactor.budget({
        instanceId: this.instanceId,
        isDelegatedAgent: this.config.isDelegatedAgent || false,
        generateId: () => this.generateId(),
        signal: new AbortController().signal,
        functions,
        dynamicContext,
        modelMaxOutput: this.appConfig.max_tokens,
      }));
    } catch (error) {
      logger.debug('[AGENT_CONTEXT]', this.instanceId, 'Could not publish context budget:', error);
    }
  }

  /**
   * Emit an activity event
   */
  private emitEvent(event: any): void {
    this.activityStream.emit(event);
  }

  /**
   * Emit AGENT_END event with interruption flag
   * Handles the agentEndEmitted guard internally to prevent duplicate emissions
   */
  private emitAgentEnd(
    interrupted: boolean = false,
    interruptionCause?: string,
    content?: string
  ): void {
    if (this.invocationState.agentEndEmitted) return;
    const outcome = this.turnController.snapshot();
    this.emitEvent({
      id: this.generateId(),
      type: ActivityEventType.AGENT_END,
      timestamp: Date.now(),
      data: {
        interrupted: interrupted && outcome.state !== 'failed',
        interruptionCause,
        content,
        status: outcome.state === 'failed' ? 'error' : interrupted ? 'cancelled' : 'done',
        error: outcome.error,
        isDelegatedAgent: this.config.isDelegatedAgent || false,
        instanceId: this.instanceId,
        agentName: this.config.agentType || 'ally',
      },
    });
    this.invocationState.agentEndEmitted = true;
  }

  /**
   * Generate a unique ID for events
   */
  private generateId(): string {
    // Generate agent ID: agent-{timestamp}-{7-char-random} (base-36, skip '0.' prefix)
    return `agent-${Date.now()}-${Math.random().toString(ID_GENERATION.RANDOM_STRING_RADIX).substring(ID_GENERATION.RANDOM_STRING_SUBSTRING_START, ID_GENERATION.RANDOM_STRING_SUBSTRING_START + ID_GENERATION.RANDOM_STRING_LENGTH_SHORT)}`;
  }

  /**
   * Find the index of the last assistant message in the conversation
   * Used for interjection detection after permission denials
   */
  private findLastAssistantMessageIndex(messages: readonly Message[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') {
        return i;
      }
    }
    return -1;
  }

  /**
   * Check if there's a pending user interjection after the given message index
   */
  private hasPendingInterjection(messages: readonly Message[], afterIndex: number): boolean {
    return messages.slice(afterIndex + 1).some(
      (msg) => msg?.role === 'user' && msg?.metadata?.isInterjection === true
    );
  }

  /**
   * Continue processing after permission denial when user provided interjection
   * Handles multiple consecutive interjections with a retry limit
   */
  private async continueWithInterjection(executionContext: AgentExecutionContext): Promise<string> {
    let retryCount = 0;

    while (retryCount < AGENT_CONFIG.MAX_INTERJECTION_RETRIES) {
      retryCount++;
      logger.debug('[AGENT]', this.instanceId, `Permission denied but user provided instructions - continuing (attempt ${retryCount}/${AGENT_CONFIG.MAX_INTERJECTION_RETRIES})`);
      this.prepareInterjectionContinuation();

      try {
        const response = await this.getLLMResponse(executionContext);
        return await this.processLLMResponse(response, executionContext);
      } catch (retryError) {
        // Check if this is another permission denial with interjection
        if (isPermissionDeniedError(retryError)) {
          const messages = this.conversationManager.getMessages();
          const lastAssistantIdx = this.findLastAssistantMessageIndex(messages);

          if (this.hasPendingInterjection(messages, lastAssistantIdx)) {
            continue; // Loop to handle the new interjection
          }
        }
        throw retryError; // No interjection or not a permission error
      }
    }

    // Exceeded retry limit
    logger.warn('[AGENT]', this.instanceId, `Exceeded maximum interjection retries (${AGENT_CONFIG.MAX_INTERJECTION_RETRIES})`);
    return this.endInterrupted(PERMISSION_MESSAGES.USER_FACING_DENIAL);
  }

  /**
   * Restore focus without full cleanup
   *
   * Used for pooled agents that need focus restored but shouldn't be fully cleaned up.
   * This is called before releasing agents back to the pool. Idempotent: cleanup()
   * calls it again and the second call is a no-op.
   */
  async restoreFocus(): Promise<void> {
    await this.focusScope.release();
  }


  /**
   * Generate a checkpoint reminder for the agent
   *
   * NOTE: Phase 1 implementation - tracking and generation only
   * Phase 2 will integrate this into the response flow by calling this method
   * before tool execution and injecting the reminder into tool results
   *
   * @returns Checkpoint reminder string or null if not needed
   */
  public generateCheckpointReminder(): string | null {
    return this.checkpointTracker.generateReminder();
  }

  /**
   * Drain work and release owned resources. Borrowed model clients and streams
   * remain with their composition owner across root-agent replacement.
   */
  cleanup(): Promise<void> {
    this.closing = true;
    this.promptCacheKeeper.close(); // aborts any in-flight refresh and stops timers
    this.cleanupPromise ??= this.performCleanup();
    return this.cleanupPromise;
  }

  /** Explicitly hand composition-owned resources back before replacing this agent. */
  relinquishSharedResources(client: ModelClient | null, stream: ActivityStream | null): void {
    if (client === this.modelClient) this.ownsModelClient = false;
    if (stream === this.activityStream) this.ownsActivityStream = false;
  }

  private async performCleanup(): Promise<void> {
    logger.debug('[AGENT_CLEANUP]', this.instanceId, 'Cleanup started');
    await this.stopAndDrain();

    this.conversationView.close();
    this.sessionRuntime?.dispose();
    ServiceRegistry.getInstance().get('tool_activation_registry')?.clear(this.instanceId);

    // Stop activity monitoring
    this.stopActivityMonitoring();

    for (const unsubscribe of this.streamProgressUnsubscribes) {
      unsubscribe();
    }
    this.streamProgressUnsubscribes = [];

    // Clean up ActivityStream listeners to prevent memory leaks
    // This is critical for long-running sessions with many agents.
    //
    // Composition roots retain shared streams across agent replacement; scoped
    // child streams and standalone agents release their own stream here.
    if (this.ownsActivityStream && this.activityStream && typeof this.activityStream.cleanup === 'function') {
      this.activityStream.cleanup();
    }

    // Restore focus
    await this.restoreFocus();

    // Shared clients are borrowed; dedicated and standalone clients are owned.
    if (this.ownsModelClient && this.modelClient.close) {
      await this.modelClient.close();
    }

    logger.debug('[AGENT_CLEANUP]', this.instanceId, 'Cleanup completed');
  }

  /** Stop admission and await the entire admitted turn, including final bookkeeping. */
  async stopAndDrain(): Promise<void> {
    this.closing = true;
    this.inputQueue.close();
    this.interrupt({ kind: 'user_cancel' });
    await this.conversationOperations.close();
    await this.turnCompletion;
    await this.inputQueue.whenIdle();
  }
}
