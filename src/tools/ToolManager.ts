/**
 * ToolManager - Registry and execution manager for all tools
 *
 * Handles tool registration, function definition generation, validation,
 * and execution orchestration with permission checks.
 */

import { BaseTool } from './BaseTool.js';
import { ToolValidator } from './ToolValidator.js';
import { FunctionDefinition, ToolResult, ToolExecutionContext } from '../types/index.js';
import { FormManager } from '../services/FormManager.js';
import { formatError, createStructuredError } from '../utils/errorUtils.js';
import { DuplicateDetector } from '../services/DuplicateDetector.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { logger } from '../services/Logger.js';
import { validateToolName } from '../utils/namingValidation.js';
import { isPermissionDeniedError } from '../security/PathSecurity.js';
import { DelegationContextManager } from '../services/DelegationContextManager.js';

export class ToolManager {
  private tools: Map<string, BaseTool>;
  private validator: ToolValidator;
  private duplicateDetectors = new Map<string, DuplicateDetector>();
  private functionDefinitionsCache: Map<string, FunctionDefinition[]> = new Map();
  private delegationContextManager: DelegationContextManager;

  constructor(tools: BaseTool[]) {
    this.tools = new Map();
    this.validator = new ToolValidator();
    this.delegationContextManager = new DelegationContextManager();

    for (const tool of tools) {
      this.validateRegistration(tool);
      this.tools.set(tool.name, tool);
    }
  }

  private validateRegistration(tool: BaseTool): void {
    const validation = validateToolName(tool.name);
    if (!validation.valid) {
      throw new Error(`Failed to register tool: ${validation.error}`);
    }
    if (typeof tool.validateConfiguration === 'function') tool.validateConfiguration();
  }

  /**
   * Get a tool by name
   */
  getTool(name: string): BaseTool | undefined {
    return this.tools.get(name);
  }

  /**
   * Get all registered tools
   */
  getAllTools(): BaseTool[] {
    return Array.from(this.tools.values());
  }

  /** Tools that can open a human-input form and must be hidden in auto runs. */
  getInteractiveToolNames(): string[] {
    return Array.from(this.tools.values())
      .filter(tool => tool.supportsInteractiveForm)
      .map(tool => tool.name);
  }

  /**
   * Names of tools restricted to the main assistant. Delegated agents
   * (isDelegatedAgent) exclude these from their function definitions.
   */
  getMainAgentOnlyToolNames(): string[] {
    return Array.from(this.tools.values())
      .filter(tool => tool.mainAgentOnly)
      .map(tool => tool.name);
  }

  /**
   * Register additional tools at runtime
   *
   * @param tools - Array of tools to register
   */
  registerTools(tools: BaseTool[]): void {
    // Validate the entire batch before publishing any replacement.
    for (const tool of tools) this.validateRegistration(tool);
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
    // Clear cache after bulk registration
    this.functionDefinitionsCache.clear();
  }

  /**
   * Register a single contextual tool at runtime
   *
   * Contextual tools are dynamically added based on the current context
   * (e.g., plugin-provided tools). This method checks for duplicates
   * to prevent overwriting existing tools.
   *
   * @param tool - Tool to register
   * @throws Error if tool name is invalid
   */
  registerTool(tool: BaseTool): void {
    this.validateRegistration(tool);

    if (this.tools.has(tool.name)) {
      logger.debug(`[TOOL_MANAGER] Tool '${tool.name}' already registered, skipping duplicate`);
      return;
    }
    this.tools.set(tool.name, tool);
    // Invalidate cache when tool is registered
    this.functionDefinitionsCache.clear();
    logger.debug(`[TOOL_MANAGER] Registered contextual tool: ${tool.name}`);
  }

  /**
   * Unregister a contextual tool by name
   *
   * Removes a dynamically added tool from the registry. Only removes
   * if the tool exists; silently handles non-existent tools.
   *
   * @param toolName - Name of the tool to unregister
   */
  unregisterTool(toolName: string): void {
    if (!this.tools.has(toolName)) {
      logger.debug(`[TOOL_MANAGER] Tool '${toolName}' not found, skipping unregister`);
      return;
    }
    this.tools.delete(toolName);
    // Invalidate cache when tool is unregistered
    this.functionDefinitionsCache.clear();
    logger.debug(`[TOOL_MANAGER] Unregistered contextual tool: ${toolName}`);
  }

  /**
   * Clear the function definitions cache
   *
   * Called when plan mode state changes to ensure the next LLM call
   * gets the correct set of available tools.
   */
  clearDefinitionsCache(): void {
    this.functionDefinitionsCache.clear();
    logger.debug('[TOOL_MANAGER] Function definitions cache cleared');
  }

  /**
   * Inject FormManager into all registered tools
   *
   * This enables tools to request interactive forms during execution.
   * Should be called after FormManager is created during initialization.
   *
   * @param formManager - FormManager instance to inject
   */
  setFormManager(formManager: FormManager): void {
    for (const tool of this.tools.values()) {
      tool.setFormManager(formManager);
    }
    logger.debug(`[TOOL_MANAGER] FormManager injected into ${this.tools.size} tools`);
  }

  /**
   * Generate function definitions for all tools
   *
   * @param excludeTools - Optional list of tool names to exclude
   * @param allowedTools - Optional list of tool names to ALLOW (if specified, ONLY these tools are included)
   * @returns List of function definitions for LLM function calling
   */
  getFunctionDefinitions(excludeTools?: string[], allowedTools?: string[]): FunctionDefinition[] {
    // Get enabled plugin state from PluginManager
    let enabledPluginNames: Set<string> | null = null;
    try {
      const registry = ServiceRegistry.getInstance();
      const pluginManager = registry.get('plugin_manager');
      if (pluginManager && typeof pluginManager.getEnabledPlugins === 'function') {
        const enabled = pluginManager.getEnabledPlugins() as Array<{ pluginName: string }>;
        enabledPluginNames = new Set(enabled.map((p: { pluginName: string }) => p.pluginName));
      }
    } catch {
      // If PluginManager is not registered, include all tools
      enabledPluginNames = null;
    }

    // Generate cache key based on plugin state, exclusions and allowed tools
    const cacheKey = this.generateCacheKey(enabledPluginNames, excludeTools, allowedTools);

    // Check cache with activation-aware key
    if (this.functionDefinitionsCache.has(cacheKey)) {
      return this.functionDefinitionsCache.get(cacheKey)!;
    }

    const functionDefs: FunctionDefinition[] = [];
    const excludeSet = new Set(excludeTools || []);
    const allowedSet = allowedTools ? new Set(allowedTools) : null;

    for (const tool of this.tools.values()) {
      // Skip excluded tools
      if (excludeSet.has(tool.name)) {
        continue;
      }

      // If allowedTools is specified, ONLY include tools in that list
      if (allowedSet && !allowedSet.has(tool.name)) {
        continue;
      }

      // Filter by plugin enabled state
      if (enabledPluginNames !== null && tool.pluginName) {
        if (tool.pluginName.startsWith('plugin:')) {
          // Marketplace plugin tool: only include if plugin is enabled
          const pluginName = tool.pluginName.slice(7); // strip "plugin:" prefix
          if (!enabledPluginNames.has(pluginName)) {
            continue;
          }
        }
        // Standalone MCP tools (mcp:xxx) are always included
      }

      // Filter by plan mode (only allow read-only + plan-specific tools)
      try {
        const registry = ServiceRegistry.getInstance();
        const planModeManager = registry.get('plan_mode_manager');
        if (planModeManager?.isActive() && !planModeManager.isToolAllowed(tool.name)) {
          continue;
        }
      } catch {
        // PlanModeManager not registered yet - skip filtering
      }

      const functionDef = this.generateFunctionDefinition(tool);
      functionDefs.push(functionDef);
    }

    // Cache the result with the activation-aware key
    this.functionDefinitionsCache.set(cacheKey, functionDefs);

    return functionDefs;
  }

  /**
   * Generate a cache key based on active plugins, excluded and allowed tools
   *
   * The cache key includes the sorted list of enabled plugins to ensure that
   * cached function definitions match the current plugin state.
   *
   * @param enabledPlugins - Set of enabled plugin names (null if no plugin system)
   * @param excludeTools - Optional list of tool names to exclude
   * @returns Cache key string
   */
  private generateCacheKey(enabledPlugins: Set<string> | null, excludeTools?: string[], allowedTools?: string[]): string {
    const planModeManager = ServiceRegistry.getInstance().get('plan_mode_manager');
    // Preserve the difference between an absent allow-list and an empty one.
    // Structured fields also prevent names containing separators from colliding.
    return JSON.stringify({
      plugins: enabledPlugins === null ? null : [...enabledPlugins].sort(),
      excluded: [...new Set(excludeTools ?? [])].sort(),
      allowed: allowedTools === undefined ? null : [...new Set(allowedTools)].sort(),
      planMode: planModeManager?.isActive() ?? false,
    });
  }

  /**
   * Generate function definition for a single tool
   */
  private generateFunctionDefinition(tool: BaseTool): FunctionDefinition {
    // Keep behavioral contracts next to the tool they govern. Function
    // definitions are the one prompt surface guaranteed to accompany every
    // exposed tool (main or delegated, including runtime-filtered profiles).
    // This avoids a second, global guidance block that can drift from the
    // actual tool set while keeping UI-only labels out of argument schemas.
    const definition = tool.getFunctionDefinition();
    const guidance = this.formatToolUsageGuidance(tool);
    if (!guidance) return definition;

    return {
      ...definition,
      function: {
        ...definition.function,
        description: [definition.function.description, guidance]
          .filter(Boolean)
          .join('\n\n'),
      },
    };
  }

  private formatToolUsageGuidance(tool: BaseTool): string | undefined {
    if (!tool.usageGuidance) return undefined;
    if (!tool.pluginName) return tool.usageGuidance;

    const lines = tool.usageGuidance.split('\n');
    const firstLine = lines[0];
    if (!firstLine) return tool.usageGuidance;

    const whenMatch = firstLine.match(/^(\*\*When to use [^:]+:\*\*)/);
    lines[0] = whenMatch
      ? `${whenMatch[1]} (from plugin: ${tool.pluginName})`
      : `(from plugin: ${tool.pluginName}) ${firstLine}`;
    return lines.join('\n');
  }

  /**
   * Get all tool usage guidance strings for catalog and diagnostic consumers.
   * Live model requests receive the same text through each visible function
   * definition, assembled by generateFunctionDefinition().
   *
   * @returns Array of guidance strings from tools that provide them
   */
  getToolUsageGuidance(): string[] {
    const guidances: string[] = [];

    for (const tool of this.tools.values()) {
      const guidance = this.formatToolUsageGuidance(tool);
      if (guidance) guidances.push(guidance);
    }

    return guidances;
  }

  /**
   * Execute a tool with the given arguments
   *
   * @param toolName - Name of the tool to execute
   * @param args - Tool arguments
   * @param callId - Tool call ID from orchestrator (for streaming output)
   * @param _preApproved - Whether permission has been pre-approved
   * @param abortSignal - Optional AbortSignal for interrupting tool execution
   * @param isUserInitiated - Internal flag for user-initiated execution (not visible to model)
   * @param isContextFile - Internal flag for context file read (not visible to model)
   * @param currentAgentName - Current agent name for duplicate detection
   * @param executionContext - Optional execution context with scoped resources
   * @returns Tool result
   */
  /**
   * Common validation logic for tool calls
   *
   * Performs all standard validation checks:
   * 1. Tool existence
   * 2. Duplicate call detection
   * 3. Argument validation
   *
   * @param toolName - Name of the tool to validate
   * @param args - Tool arguments
   * @param currentAgentName - Current agent name for duplicate detection
   * @returns Object with validation result: { valid: true, tool, duplicateCheck } or { valid: false, error }
   */
  private validateToolCall(
    toolName: string,
    args: Record<string, any>,
    currentAgentName?: string,
    executionContext?: ToolExecutionContext,
    checkRepetition = true
  ):
    | { valid: true; tool: BaseTool; duplicateCheck: { isDuplicate: boolean; shouldBlock: boolean; message: string | null } }
    | { valid: false; error: ToolResult } {
    // Check tool existence
    const tool = this.tools.get(toolName);
    if (!tool) {
      const result = createStructuredError(
        `Unknown tool: ${toolName}`,
        'validation_error',
        toolName,
        { requested_tool: toolName, available_tools: Array.from(this.tools.keys()) }
      );
      result.suggestion = `Available tools: ${Array.from(this.tools.keys()).join(', ')}`;
      return { valid: false, error: result };
    }

    // Check for duplicate calls
    const duplicateCheck = checkRepetition
      ? this.getDuplicateDetector(executionContext, currentAgentName).check(toolName, args)
      : { isDuplicate: false, shouldBlock: false, message: null };
    if (duplicateCheck.shouldBlock) {
      const result = createStructuredError(
        duplicateCheck.message || 'Duplicate tool call detected',
        'validation_error',
        toolName,
        { args }
      );
      result.suggestion = 'Avoid calling the same tool with identical arguments multiple times';
      return { valid: false, error: result };
    }

    // Validate arguments
    const functionDef = this.generateFunctionDefinition(tool);
    const validation = this.validator.validateArguments(tool, functionDef, args);
    if (!validation.valid) {
      const result = createStructuredError(
        validation.error || 'Validation failed',
        validation.error_type || 'validation_error',
        toolName,
        { args, validation_errors: validation.error }
      );
      if (validation.suggestion) {
        result.suggestion = validation.suggestion;
      }
      return { valid: false, error: result };
    }

    // All validations passed
    return { valid: true, tool, duplicateCheck };
  }

  /**
   * Validate tool arguments and state before permission request
   *
   * Called by ToolOrchestrator BEFORE requesting permission for tools that require confirmation.
   * This allows failing fast on invalid states without prompting the user.
   *
   * @param toolName - Name of the tool to validate
   * @param args - Tool arguments
   * @param currentAgentName - Current agent name for duplicate detection
   * @returns ToolResult with success=false if validation fails, or null if validation passes
   */
  async validateBeforePermission(
    toolName: string,
    args: Record<string, any>,
    currentAgentName?: string,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult | null> {
    // Perform common validation
    const validationResult = this.validateToolCall(toolName, args, currentAgentName, executionContext);
    if (!validationResult.valid) {
      return validationResult.error;
    }

    // Call tool-specific pre-permission validation
    return await validationResult.tool.validateBeforePermission(args, executionContext);
  }

  async executeTool(
    toolName: string,
    args: Record<string, any>,
    callId?: string,
    _preApproved: boolean = false,
    abortSignal?: AbortSignal,
    isUserInitiated: boolean = false,
    isContextFile: boolean = false,
    currentAgentName?: string,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult> {
    // Repetition is a model failure mode. A person who names a file twice wants
    // it twice, so their calls are neither checked nor counted.
    const validationResult = this.validateToolCall(toolName, args, currentAgentName, executionContext, !isUserInitiated);
    if (!validationResult.valid) {
      return validationResult.error;
    }

    const { tool, duplicateCheck } = validationResult;

    try {
      const result = await tool.execute(args, callId, abortSignal, isUserInitiated, isContextFile, executionContext);

      if (result.success && !isUserInitiated) {
        this.getDuplicateDetector(executionContext, currentAgentName).recordCall(toolName, args);

        if (duplicateCheck.isDuplicate && duplicateCheck.message) {
          result.warning = duplicateCheck.message;
        }
      }

      return result;
    } catch (error) {
      // Propagate refusals and aborts without wrapping
      if (isPermissionDeniedError(error)) throw error;
      if (error instanceof Error && (error.name === 'AbortError' || error.message.includes('interrupted'))) {
        throw error;
      }
      return createStructuredError(
        formatError(error),
        'system_error',
        toolName,
        { args, error_message: formatError(error) }
      );
    }
  }

  /**
   * Clear current turn state
   */
  clearCurrentTurn(agentId?: string): void {
    this.getDuplicateDetector(agentId ? { agentId } : undefined).nextTurn();
  }

  /**
   * Clear all tracked state
   */
  clearState(): void {
    this.duplicateDetectors.clear();
  }

  /**
   * Get delegation context manager for delegation state tracking
   */
  getDelegationContextManager(): DelegationContextManager {
    return this.delegationContextManager;
  }

  private getDuplicateDetector(
    executionContext?: ToolExecutionContext,
    currentAgentName?: string
  ): DuplicateDetector {
    const scopeKey = executionContext?.agentId ?? currentAgentName ?? 'unscoped';
    let detector = this.duplicateDetectors.get(scopeKey);
    if (!detector) {
      detector = new DuplicateDetector();
      this.duplicateDetectors.set(scopeKey, detector);
    }
    return detector;
  }
}
