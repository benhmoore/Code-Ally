import { BaseTool } from './BaseTool.js';
import { ToolResult, FunctionDefinition, ActivityEventType, Message, type Config } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry, ScopedServiceRegistryProxy } from '../services/ServiceRegistry.js';
import { Agent, AgentConfig } from '../agent/Agent.js';
import { ModelClient } from '../llm/ModelClient.js';
import { logger } from '../services/Logger.js';
import { ToolManager } from './ToolManager.js';
import { formatError } from '../utils/errorUtils.js';
import { BUFFER_SIZES, TEXT_LIMITS, ID_GENERATION, AGENT_CONFIG, PERMISSION_MESSAGES, applyLeafDelegationPolicy, THOROUGHNESS_LEVELS, VALID_THOROUGHNESS, CONTEXT_SIZES, TOKEN_MANAGEMENT } from '../config/constants.js';
import { ModelCapabilitiesIndex } from '../services/ModelCapabilitiesIndex.js';
import { fileToBase64 } from '../utils/imageUtils.js';
import { PooledAgent } from '../services/AgentPoolService.js';
import { runFleetDelegation, backgroundedMessage } from './fleetDelegation.js';
import { getThoroughnessDuration, getThoroughnessMaxTokens, formatElapsed } from '../ui/utils/timeUtils.js';
import { createAgentPersistenceReminder } from '../utils/messageUtils.js';
import { createModelClient } from '../llm/createModelClient.js';
import { WriteScope } from '../security/WriteScope.js';
import { resolveDelegateModel, type DelegateModel } from '../services/delegateModel.js';
import { extractSummaryFromConversation } from '../utils/agentUtils.js';
import { tokenCounter } from '../services/TokenCounter.js';
import {
  registerDelegation,
  completeDelegation,
  resolveDelegationServices,
  cancelRunningBackgroundAgents,
} from '../utils/delegationUtils.js';

const LOCAL_READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'tree']);
const READ_ONLY_TOOLS = new Set([...LOCAL_READ_TOOLS, 'web-search', 'web-fetch', 'send-message']);

interface AgentExecutionParams {
  access: 'standard' | 'read-only' | 'plan';
  agentType: string;
  taskPrompt: string;
  description?: string;
  thoroughness: string;
  callId: string;
  depth: number;
  initialMessages?: Message[];
  contextImages?: string[];
  /** Model chosen for this task; omitted to use the primary model. */
  delegateModel?: DelegateModel;
  /** Files this agent may edit; omitted for no limit beyond normal permissions. */
  writeScope?: WriteScope;
  /** Auto-wake the idle main agent when this background run completes (default false). */
  notifyWhenDone?: boolean;
}

export class AgentTool extends BaseTool {
  readonly name = 'agent';
  readonly description =
    'Delegate a distinct task when parallel work or context isolation saves effort. Set read_only for research or planning';
  /** Delegates; the child agent's own tool calls are gated individually. */
  readonly capabilities = [] as const;
  readonly suppressExecutionAnimation = true; // Agent manages its own display
  readonly shouldCollapse = true; // Collapse after completion
  readonly hideOutput = true; // The fleet shows progress and owns the full transcript.
  readonly usageGuidance = `**When to use agent:**
Use read_only=true for analysis, web research and planning. Omit it for implementation. Plan mode always limits delegates to local inspection.

**Delegation is asynchronous:** Agents run concurrently and report completion automatically.
Spawn them and keep working — results are delivered to you automatically when ready.
Continue independent work after launching an agent; use wait only when you need a result.`;

  private activeDelegations: Map<string, any> = new Map();

  override companionTools(result: ToolResult): readonly string[] {
    return result.success ? ['wait', 'cancel-agent'] : [];
  }

  constructor(activityStream: ActivityStream) {
    super(activityStream);

    // Listen for global interrupt events
    this.activityStream.subscribe(ActivityEventType.INTERRUPT_ALL, () => {
      this.interruptAll();
    });
  }

  /**
   * Validate AgentTool arguments
   */
  validateArgs(args: Record<string, unknown>): { valid: boolean; error?: string; error_type?: string; suggestion?: string } | null {
    // Validate task_prompt is non-empty
    if (args.task_prompt && typeof args.task_prompt === 'string') {
      if (args.task_prompt.trim().length === 0) {
        return {
          valid: false,
          error: 'task_prompt cannot be empty',
          error_type: 'validation_error',
          suggestion: 'Provide a clear task description for the agent',
        };
      }
      if (args.task_prompt.length > 50000) {
        return {
          valid: false,
          error: 'task_prompt is too long (max 50000 characters)',
          error_type: 'validation_error',
          suggestion: 'Break down into smaller tasks or provide a more concise prompt',
        };
      }
    }

    return null;
  }

  /**
   * Provide custom function definition
   */
  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            read_only: {
              type: 'boolean',
              description: 'Limit tools to inspection, web lookup and internal messages. Plan mode forces local inspection only.',
            },
            write_paths: {
              type: 'array',
              description: 'The only files and folders this agent may edit. Edits elsewhere are refused, and two running agents cannot share a path. Set it when agents change files in parallel. Shell commands are not checked against it.',
              items: {
                type: 'string',
                format: 'local-path',
              },
            },
            task_prompt: {
              type: 'string',
              description: 'Self-contained task, including relevant paths, errors, and constraints.',
            },
            description: {
              type: 'string',
              description: 'Task label.',
            },
            thoroughness: {
              type: 'string',
              enum: ['quick', 'medium', 'very thorough', 'uncapped'],
              description: 'Depth. Use quick for lookups. Research and planning default to medium, implementation to uncapped.',
            },
            model: {
              type: 'string',
              description: 'Exact model ID. Set when the user asks for a specific model, using list-models if you do not know its ID. Omit to use the current model.',
            },
            connection: {
              type: 'string',
              description: 'Saved connection to use for model. Usually omit: the connection serving the model is found, preferring the primary.',
            },
            context_files: {
              type: 'array',
              description: 'Files to preload (maximum 40% of context).',
              items: {
                type: 'string',
                format: 'local-path',
              },
            },
            context_images: {
              type: 'array',
              description: 'Images to preload when the model supports vision.',
              items: {
                type: 'string',
                format: 'local-path',
              },
            },
            notify_when_done: {
              type: 'boolean',
              description: 'Wake on background completion (default false).',
            },
          },
          required: ['task_prompt'],
        },
      },
    };
  }

  protected async executeImpl(args: any): Promise<ToolResult> {
    this.captureParams(args);

    const agentType = 'task';
    const properties = this.getFunctionDefinition().function.parameters.properties;
    const unknown = Object.keys(args).find(key => !Object.hasOwn(properties, key));
    if (unknown) return this.formatErrorResponse('Unknown agent parameter: ' + unknown, 'validation_error');
    if (args.read_only !== undefined && typeof args.read_only !== 'boolean') {
      return this.formatErrorResponse('read_only must be a boolean', 'validation_error');
    }
    const taskPrompt = args.task_prompt;
    const writePaths = args.write_paths;
    if (writePaths !== undefined) {
      if (!Array.isArray(writePaths) || !writePaths.length || !writePaths.every(value => typeof value === 'string')) {
        return this.formatErrorResponse('write_paths must list at least one file or folder path', 'validation_error');
      }
      if (args.read_only) return this.formatErrorResponse('A read_only agent cannot have write_paths', 'validation_error');
    }
    const description = typeof args.description === 'string' ? args.description.trim() : undefined;
    const thoroughness = args.thoroughness;
    const contextFiles = args.context_files;
    const contextImages = args.context_images;
    // Auto-wake on completion is opt-in for model-chosen background runs.
    const notifyWhenDone = args.notify_when_done === true;

    // Validate task_prompt parameter
    if (!taskPrompt || typeof taskPrompt !== 'string') {
      return this.formatErrorResponse(
        'task_prompt parameter is required and must be a string',
        'validation_error',
        'Example: agent(task_prompt="Analyze this code")'
      );
    }

    if (args.description !== undefined && typeof args.description !== 'string') {
      return this.formatErrorResponse(
        'description must be a string',
        'validation_error'
      );
    }

    if (description && description.length > 120) {
      return this.formatErrorResponse(
        'description is too long. Maximum length is 120 characters',
        'validation_error',
        'Use a short task label; keep full instructions in task_prompt'
      );
    }

    // Validate thoroughness parameter
    if (thoroughness !== undefined && !VALID_THOROUGHNESS.includes(thoroughness)) {
      return this.formatErrorResponse(
        `thoroughness must be one of: ${VALID_THOROUGHNESS.join(', ')}`,
        'validation_error',
        'Example: agent(task_prompt="...", thoroughness="medium")'
      );
    }

    for (const key of ['model', 'connection'] as const) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim())) {
        return this.formatErrorResponse(`${key} must be a non-empty string`, 'validation_error');
      }
    }
    if (args.connection !== undefined && args.model === undefined) {
      return this.formatErrorResponse('connection requires model', 'validation_error');
    }

    // Validate context_files parameter if provided
    if (contextFiles !== undefined) {
      if (!Array.isArray(contextFiles)) {
        return this.formatErrorResponse(
          'context_files must be an array of file paths',
          'validation_error',
          'Example: agent(task_prompt="...", context_files=["src/file1.ts", "src/file2.ts"])'
        );
      }
      // Validate each item is a string
      if (!contextFiles.every((f: any) => typeof f === 'string')) {
        return this.formatErrorResponse(
          'context_files must contain only strings',
          'validation_error',
          'Example: agent(task_prompt="...", context_files=["src/file1.ts", "src/file2.ts"])'
        );
      }
    }

    // Validate context_images parameter if provided
    if (contextImages !== undefined) {
      if (!Array.isArray(contextImages)) {
        return this.formatErrorResponse(
          'context_images must be an array of image file paths',
          'validation_error',
          'Example: agent(task_prompt="...", context_images=["screenshot.png", "diagram.jpg"])'
        );
      }
      // Validate each item is a string
      if (!contextImages.every((f: any) => typeof f === 'string')) {
        return this.formatErrorResponse(
          'context_images must contain only strings',
          'validation_error',
          'Example: agent(task_prompt="...", context_images=["screenshot.png", "diagram.jpg"])'
        );
      }
    }

    // Extract current agent depth and validate nesting limit
    const registry = this.getExecutionRegistry();
    const currentAgent = registry.get('agent');
    const currentDepth = currentAgent?.getAgentDepth?.() ?? 0;
    const newDepth = currentDepth + 1;

    // Validate depth limit
    if (newDepth > AGENT_CONFIG.MAX_AGENT_DEPTH) {
      return this.formatErrorResponse(
        `Cannot delegate to agent '${agentType}': maximum nesting depth (${AGENT_CONFIG.MAX_AGENT_DEPTH}) exceeded. Current depth: ${currentDepth}, attempted depth: ${newDepth}.`,
        'depth_limit_exceeded'
      );
    }

    const planMode = registry.get('plan_mode_manager')?.isActive();
    let writeScope: WriteScope | undefined;
    if (writePaths) {
      try {
        writeScope = await WriteScope.create(writePaths);
      } catch (error) {
        return this.formatErrorResponse(formatError(error), 'validation_error');
      }
    }
    // Execute single agent - pass currentCallId to avoid race conditions
    // IMPORTANT: this.currentCallId is set by BaseTool.execute() before executeImpl is called
    // We capture it here to avoid it being overwritten by concurrent executions
    const callId = this.currentCallId;
    if (!callId) {
      return this.formatErrorResponse(
        'Internal error: callId not set',
        'system_error'
      );
    }

    let delegateModel: DelegateModel | undefined;
    if (args.model !== undefined) {
      const signal = this.currentAbortSignal;
      const { appConfig } = resolveDelegationServices(this.name, registry);
      try {
        delegateModel = await resolveDelegateModel(
          appConfig, { model: args.model.trim(), connection: args.connection?.trim() }, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        return this.formatErrorResponse(formatError(error), 'validation_error');
      }
    }

    // Handle context_files: Read files before creating agent
    let initialMessages: Message[] | undefined;

    if (contextFiles && contextFiles.length > 0) {
      try {
        // Get ToolManager and ReadTool from ServiceRegistry
        const serviceRegistry = ServiceRegistry.getInstance();
        const toolManager = serviceRegistry.get('tool_manager');

        if (!toolManager) {
          return this.formatErrorResponse(
            'Tool manager not available for context file reading',
            'system_error'
          );
        }

        const readTool = toolManager.getTool('read');
        if (!readTool) {
          return this.formatErrorResponse(
            'Read tool not available for context file reading',
            'system_error'
          );
        }

        const contextSize = delegateModel?.config.context_size
          ?? serviceRegistry.get('token_manager')?.getContextSize()
          ?? serviceRegistry.get('config_manager')?.getConfig().context_size
          ?? CONTEXT_SIZES.MEDIUM;
        const contextTokenLimit = Math.floor(
          contextSize * TOKEN_MANAGEMENT.CONTEXT_FILE_READ_MAX_PERCENT
        );
        let contextTokens = 0;
        const calls: NonNullable<Message['tool_calls']> = [];
        const results: Message[] = [];

        // ReadTool deliberately has a one-path contract. Keep delegation
        // preloading on that same contract instead of inventing a private batch
        // shape, and preserve standard assistant-call/tool-result pairing.
        const { createToolResultMessage } = await import('../llm/FunctionCalling.js');
        for (const [index, filePath] of contextFiles.entries()) {
          const toolCallId = `read-context-${Date.now()}-${index}-${Math.random().toString(ID_GENERATION.RANDOM_STRING_RADIX).substring(ID_GENERATION.RANDOM_STRING_SUBSTRING_START, ID_GENERATION.RANDOM_STRING_SUBSTRING_START + ID_GENERATION.RANDOM_STRING_LENGTH_LONG)}`;
          calls.push({
            id: toolCallId,
            type: 'function' as const,
            function: {
              name: 'read',
              arguments: { file_path: filePath },
            },
          });

          const result = await toolManager.executeTool(
            'read',
            {
              file_path: filePath,
              description: 'Load context file for agent',
            },
            toolCallId,
            false, // isRetry
            undefined, // abort signal (agent doesn't exist yet)
            false, // isUserInitiated
            true,  // isContextFile - enables per-result limit
            agentType,
            {
              agentId: `context:${toolCallId}`,
              agentName: agentType,
            }
          );

          if (!result || (!result.success && !result.error)) {
            return this.formatErrorResponse(
              `Failed to read context file ${filePath}: Invalid result from ReadTool`,
              'execution_error'
            );
          }
          if (!result.success) {
            return this.formatErrorResponse(
              `Failed to read context file ${filePath}: ${result.error || 'Unknown error'}`,
              result.error_type || 'execution_error'
            );
          }

          contextTokens += tokenCounter.count(JSON.stringify(result));
          if (contextTokens > contextTokenLimit) {
            return this.formatErrorResponse(
              `Context files exceed the ${contextTokenLimit}-token preload limit after ${filePath}`,
              'validation_error',
              'Provide fewer or smaller context_files; put additional paths in task_prompt for the agent to inspect selectively.'
            );
          }
          results.push(createToolResultMessage(toolCallId, 'read', result));
        }

        const assistantMessage: Message = {
          role: 'assistant' as const,
          content: '',
          tool_calls: calls,
        };

        // Store messages to pass to agent creation
        initialMessages = [assistantMessage, ...results];

      } catch (error) {
        // If file reading fails, return error
        return this.formatErrorResponse(
          `Failed to read context files: ${error instanceof Error ? error.message : 'Unknown error'}`,
          'execution_error'
        );
      }
    }

    const access = planMode ? 'plan' : args.read_only ? 'read-only' : 'standard';
    return await this.executeSingleAgent({
      access,
      agentType,
      taskPrompt,
      description,
      thoroughness: thoroughness ?? (access === 'standard' ? THOROUGHNESS_LEVELS.UNCAPPED : THOROUGHNESS_LEVELS.MEDIUM),
      callId,
      depth: newDepth,
      initialMessages,
      contextImages,
      delegateModel,
      writeScope,
      notifyWhenDone,
    });
  }

  private async executeSingleAgent(params: AgentExecutionParams): Promise<ToolResult> {
    const { agentType, taskPrompt, thoroughness, callId } = params;

    logger.debug('[AGENT_TOOL] executeSingleAgent START:', agentType, 'callId:', callId, 'thoroughness:', thoroughness);

    try {
      const registry = this.getExecutionRegistry();
      const configManager = registry.get('config_manager');
      const config = params.delegateModel?.config ?? configManager?.getConfig();
      const agentModel = config?.model || 'unknown';

      // Emit agent start event
      this.emitEvent({
        id: callId,
        type: ActivityEventType.AGENT_START,
        timestamp: Date.now(),
        data: {
          agentName: agentType,
          taskPrompt,
          model: agentModel,
        },
      });

      const task = await this.executeAgentTask(params);
      return this.formatSuccessResponse({
        content: task.result,
        agent_used: agentType,
        model: agentModel,
        ...(params.delegateModel ? { connection: params.delegateModel.connection } : {}),
        _agentModel: agentModel, // Persisted for display; never sent to the model
        duration_seconds: 0,
        ...(task.agent_id ? { agent_id: task.agent_id, ...createAgentPersistenceReminder(task.agent_id) } : {}),
      });
    } catch (error) {
      const errorType = (error as any)?.error_type || 'system_error';
      const result = this.formatErrorResponse(
        `Error executing agent task: ${formatError(error)}`,
        errorType,
        undefined,
        { agent_used: agentType }
      );
      return result;
    }
  }

  /**
   * Acquire agent from pool or create ephemeral agent
   */
  private async acquireOrCreateAgent(params: {
    agentConfig: AgentConfig;
    toolManager: ToolManager;
    modelClient: ModelClient;
    configManager: any;
    permissionManager: any;
    agentType: string;
  }): Promise<{ agent: Agent; pooledAgent: PooledAgent | null; agentId: string | null }> {
    const { agentConfig, toolManager, modelClient, configManager, permissionManager, agentType } =
      params;

    const registry = this.getExecutionRegistry();
    const agentPoolService = registry.get('agent_pool');

    if (!agentPoolService) {
      // Graceful fallback: AgentPoolService not available
      logger.debug('[AGENT_TOOL] AgentPoolService not available, falling back to ephemeral agent');
      // Ephemeral fallback (no pool): still isolate the sub-agent on its own scoped stream.
      const agent = new Agent(modelClient, toolManager, this.activityStream.createScoped(`${agentType}-ephemeral`), agentConfig, configManager, permissionManager);
      return { agent, pooledAgent: null, agentId: null };
    }

    // Acquire agent from pool
    logger.debug('[AGENT_TOOL] Acquiring agent from pool with poolKey:', agentConfig._poolKey);
    // Always pass the client resolved for this invocation. The pool's default
    // client reflects service-construction time and may be stale after a CLI or
    // runtime model override, even when targetModel now matches config.model.
    const pooledAgent = await agentPoolService.acquire(agentConfig, toolManager, modelClient);
    const agentId = pooledAgent.agentId;
    logger.debug(`[AGENT_TOOL] Using pooled agent ${agentId} for ${agentType}`);
    return { agent: pooledAgent.agent, pooledAgent, agentId };
  }

  /**
   * Execute agent and capture result
   */
  private async executeAgent(params: {
    agent: Agent;
    agentType: string;
    taskPrompt: string;
    callId: string;
    maxDuration: number | undefined;
    thoroughness: string;
    images?: string[];
  }): Promise<string> {
    const { agent, agentType, taskPrompt, callId, maxDuration, thoroughness, images } = params;

    logger.debug('[AGENT_TOOL] Sending message to sub-agent...');
    const response = await agent.sendMessage(
      `Execute this task: ${taskPrompt}`,
      {
        parentCallId: callId,
        agentMessage: { messageId: callId, sender: this.getExecutionRegistry().get('agent')?.getInstanceId() ?? 'parent' },
        maxDuration,
        thoroughness,
      },
      images
    );
    logger.debug('[AGENT_TOOL] Sub-agent response received, length:', response?.length || 0);

    // Ensure we have a substantial response
    if (!response || response.trim().length === 0) {
      logger.debug('[AGENT_TOOL] Sub-agent returned empty response, attempting to extract summary from conversation');
      const summary = extractSummaryFromConversation(
        agent,
        '[AGENT_TOOL]',
        `Agent '${agentType}' work summary:`,
        BUFFER_SIZES.AGENT_RECENT_MESSAGES
      );
      if (summary) {
        return summary;
      }

      // Last resort: try to get a summary by asking explicitly
      logger.debug('[AGENT_TOOL] Attempting to request explicit summary from sub-agent');
      try {
        const explicitSummary = await agent.sendMessage(
          'Please provide a concise summary of what you accomplished, found, or determined while working on this task.',
          {
            parentCallId: callId,
            agentMessage: { messageId: `${callId}:summary`, sender: 'parent' },
            maxDuration,
            thoroughness,
          }
        );
        if (explicitSummary && explicitSummary.trim().length > 0) {
          return explicitSummary;
        }
      } catch (summaryError) {
        logger.debug('[AGENT_TOOL] Failed to get explicit summary:', summaryError);
      }
      return `Agent '${agentType}' completed the task but did not provide a summary.`;
    }

    // Check if response is just an interruption or error message
    if (
      response.includes('[Request interrupted') ||
      response.includes('Interrupted. Tell Ally what to do instead.') ||
      response.includes('Permission denied. Tell Ally what to do instead.') ||
      response === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION ||
      response === PERMISSION_MESSAGES.USER_FACING_DENIAL ||
      response.length < TEXT_LIMITS.AGENT_RESPONSE_MIN
    ) {
      logger.debug('[AGENT_TOOL] Sub-agent response seems incomplete, attempting to extract summary');
      const summary = extractSummaryFromConversation(
        agent,
        '[AGENT_TOOL]',
        `Agent '${agentType}' work summary:`,
        BUFFER_SIZES.AGENT_RECENT_MESSAGES
      );
      if (summary && summary.length > response.length) {
        return summary;
      }
    }

    return response;
  }

  /**
   * Format execution response with agent metadata
   */

  /**
   * Cleanup and release agent resources
   */
  private async releaseAgent(params: {
    pooledAgent: PooledAgent | null;
    subAgent: Agent;
    callId: string;
  }): Promise<void> {
    const { pooledAgent, subAgent, callId } = params;

    if (pooledAgent) {
      logger.debug('[AGENT_TOOL] Releasing agent back to pool');
      pooledAgent.release();
    } else {
      // Cleanup ephemeral agent (only if AgentPoolService was unavailable)
      await subAgent.cleanup();
    }

    // Finalize the delegation context (transition to completing, then clear).
    completeDelegation(callId);
  }

  /**
   * Execute a task using the specified agent
   *
   * Agents always persist in the agent pool for reuse.
   */
  private async executeAgentTask(params: AgentExecutionParams): Promise<{ result: string; agent_id?: string }> {
    const { access, agentType, taskPrompt, description, thoroughness, callId, depth, initialMessages, contextImages, delegateModel, writeScope, notifyWhenDone } = params;

    logger.debug('[AGENT_TOOL] executeAgentTask START for callId:', callId, 'thoroughness:', thoroughness);

    // Validate services
    const { registry, mainModelClient, toolManager, appConfig, configManager, permissionManager } =
      resolveDelegationServices(this.name, this.getExecutionRegistry());
    const manager = registry.get('background_agent_manager');
    if (!manager) throw new Error('Asynchronous agent execution is unavailable. No agent was started.');

    logger.debug('[AGENT_TOOL] Agent depth:', depth);

    // Determine target model and create model client
    const config: Config = delegateModel?.config ?? appConfig;
    const targetModel = config.model;
    const maxTokens = Math.min(config.max_tokens, getThoroughnessMaxTokens(thoroughness as any, config.max_tokens));
    logger.debug(`[AGENT_TOOL] Set maxTokens to ${maxTokens} for thoroughness: ${thoroughness}`);

    const dedicatedClient = delegateModel || maxTokens !== config.max_tokens ? await createModelClient({
      config,
      maxTokens,
      activityStream: this.activityStream,
    }) : undefined;
    const modelClient = dedicatedClient ?? mainModelClient;

    // Map thoroughness to max duration
    const maxDuration = getThoroughnessDuration(thoroughness as any);
    logger.debug('[AGENT_TOOL] Set maxDuration to', maxDuration, 'minutes for thoroughness:', thoroughness);

    const permitted = access === 'plan' ? LOCAL_READ_TOOLS : access === 'read-only' ? READ_ONLY_TOOLS : undefined;
    const tools = toolManager.getAllTools().filter(tool => !permitted || permitted.has(tool.name));
    const allowedTools = applyLeafDelegationPolicy(tools.map(tool => tool.name), depth);
    const scopedRegistry = new ScopedServiceRegistryProxy(registry);
    const agentConfig: AgentConfig = {
      agentType,
      taskPrompt,
      config: { ...config, max_tokens: maxTokens },
      agentDepth: depth,
      initialMessages,
      isDelegatedAgent: true,
      parentAgent: registry.get('agent') ?? undefined,
      _scopedRegistry: scopedRegistry,
      _pinnedModel: delegateModel !== undefined,
      ...(dedicatedClient && { _resourceOwnership: { modelClient: 'owned', activityStream: 'owned' } }),
      _poolKey: JSON.stringify([callId, access, allowedTools]),
      allowedTools,
      writeScope,
      baseAgentPrompt: [
        'Complete the assigned task within scope. Use supplied evidence and inspect only missing facts. Read narrow ranges and preserve concise findings.',
        'Ground plans in existing code and include verification steps. For web research, verify claims against authoritative sources and cite URLs.',
        permitted
          ? 'Read-only assignment. Return findings or a proposed plan. Do not modify files or ask others to make changes.'
          : 'For implementation, make focused changes and verify them with relevant tests or builds. Report any remaining issues.',
        ...(writeScope ? [`Edit only: ${writeScope.describe()}. Edits elsewhere are refused. Do not change other files with shell commands; report what they need instead.`] : []),
      ].join('\n'),
    };
    const effectiveToolManager = new ToolManager(tools.filter(tool => allowedTools.includes(tool.name)));
    const formManager = registry.get('form_manager');
    if (formManager) {
      effectiveToolManager.setFormManager(formManager);
      logger.debug('[AGENT_TOOL] FormManager injected into agent ToolManager');
    }
    // Acquire/create agent
    logger.debug('[AGENT_TOOL] Creating sub-agent with parentCallId:', callId);
    const { agent: subAgent, pooledAgent, agentId } = await this.acquireOrCreateAgent({
      agentConfig,
      toolManager: effectiveToolManager,
      modelClient,
      configManager,
      permissionManager,
      agentType,
    }).catch(async error => {
      await dedicatedClient?.close?.(); // No agent took ownership
      throw error;
    });

    // Register sub-agent in scoped registry (now that agent instance exists)
    scopedRegistry.registerInstance('agent', subAgent);
    // Size the child's reads and searches by its own context, not the parent's.
    scopedRegistry.registerInstance('token_manager', subAgent.getTokenManager());
    logger.debug('[AGENT_TOOL] Registered sub-agent in scoped registry');

    // Register delegation
    if (pooledAgent) {
      registerDelegation(callId, 'agent', pooledAgent);
    }

    // Track active delegation
    this.activeDelegations.set(callId, {
      subAgent,
      agentName: agentType,
      taskPrompt,
      startTime: Date.now(),
    });

    // Process context_images if provided
    let processedImages: string[] | undefined;
    if (contextImages && contextImages.length > 0) {
      // Check if target model supports images
      const endpoint = config.endpoint || 'http://localhost:11434';
      const capabilitiesIndex = ModelCapabilitiesIndex.getInstance();
      await capabilitiesIndex.load();
      const supportsImages = delegateModel?.supportsImages
        ?? (targetModel ? capabilitiesIndex.getCapabilities(targetModel, endpoint)?.supportsImages : undefined);

      if (supportsImages === false) {
        logger.debug(`[AGENT_TOOL] Model ${targetModel} does not support images, skipping context_images`);
      } else {
        // Convert image paths to base64
        try {
          processedImages = await Promise.all(
            contextImages.map(async (imagePath) => {
              return await fileToBase64(imagePath);
            })
          );
          logger.debug(`[AGENT_TOOL] Loaded ${processedImages.length} context images for agent`);
        } catch (error) {
          logger.warn(`[AGENT_TOOL] Failed to load context images: ${error instanceof Error ? error.message : 'Unknown error'}`);
          // Continue without images rather than failing the entire task
        }
      }
    }

    const cleanup = async () => {
      this.activeDelegations.delete(callId);
      await this.releaseAgent({ pooledAgent, subAgent, callId });
    };

    const outcome = await runFleetDelegation({
      manager,
      activityStream: this.activityStream,
      agentType,
      taskPrompt,
      description,
      callId,
      subAgent,
      parentAgent: registry.get('agent') ?? undefined,
      agentId,
      messaging: registry.get('agent_messaging') ?? undefined,
      pooledAgent: pooledAgent ?? null,
      run: () => this.executeAgent({ agent: subAgent, agentType, taskPrompt, callId, maxDuration, thoroughness, images: processedImages }),
      cleanup,
      buildEndData: () => ({ toolUseCount: subAgent.getToolUseCount() }),
    });

    if (notifyWhenDone) registry.get('background_task_registry')?.markWatched(outcome.taskId);
    return {
      result: backgroundedMessage(outcome.taskId, agentType, 'started'),
      agent_id: agentId ?? undefined,
    };
  }

  /**
   * Get currently active delegations
   */
  getActiveDelegations(): Map<string, any> {
    return new Map(this.activeDelegations);
  }

  /**
   * Interrupt all active sub-agents
   * Called when user presses Ctrl+C
   */
  interruptAll(): void {
    logger.debug('[AGENT_TOOL] Interrupting', this.activeDelegations.size, 'active sub-agents');
    for (const [callId, delegation] of this.activeDelegations.entries()) {
      const subAgent = delegation.subAgent;
      if (subAgent && typeof subAgent.interrupt === 'function') {
        logger.debug('[AGENT_TOOL] Interrupting sub-agent:', callId);
        subAgent.interrupt();
      }
    }

    // Cancellation covers every asynchronous run owned by the fleet manager.
    cancelRunningBackgroundAgents();
  }

  /**
   * Format subtext for display in UI
   * Shows full task_prompt (no truncation - displayed on separate indented lines)
   */
  formatSubtext(args: Record<string, any>): string | null {
    const taskPrompt = args.task_prompt as string;

    if (!taskPrompt) {
      return null;
    }

    return taskPrompt;
  }

  /**
   * Get parameters shown in subtext
   * AgentTool shows both 'task_prompt' and 'description' in subtext
   */
  getSubtextParameters(): string[] {
    return ['task_prompt', 'description'];
  }

  /**
   * Custom result preview
   */
  getResultPreview(result: ToolResult, maxLines: number = 3): string[] {
    if (!result.success) {
      return super.getResultPreview(result, maxLines);
    }

    const lines: string[] = [];


    // Show duration if available
    if (result.duration_seconds !== undefined) {
      lines.push(`Duration: ${formatElapsed(result.duration_seconds)}`);
    }

    // Show content preview
    if (result.content) {
      const contentPreview =
        result.content.length > TEXT_LIMITS.AGENT_RESULT_PREVIEW_MAX
          ? result.content.substring(0, TEXT_LIMITS.AGENT_RESULT_PREVIEW_MAX - 3) + '...'
          : result.content;
      lines.push(contentPreview);
    }

    return lines.slice(0, maxLines);
  }
}
