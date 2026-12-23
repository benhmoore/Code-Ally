/**
 * BaseTool - Abstract base class for all tools
 *
 * Provides common functionality for tool execution, error handling,
 * and event emission. All concrete tools must extend this class.
 */

import {
  ToolResult,
  ActivityEvent,
  ActivityEventType,
  ErrorType,
  ToolExecutionContext,
  FormSchema,
  FunctionDefinition,
} from '../types/index.js';
import { ToolCapability, capabilitiesRequireConfirmation } from './ToolCapability.js';
import { collectLocalPaths } from './schemaPaths.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { formatError } from '../utils/errorUtils.js';
import { TOOL_OUTPUT_ESTIMATES } from '../config/toolDefaults.js';
import { TEXT_LIMITS } from '../config/constants.js';
import { logger } from '../services/Logger.js';
import { FormManager, FormCancelledError } from '../services/FormManager.js';
import { createUnifiedDiff } from '../utils/diffUtils.js';
import { renderToolResult, toModelToolResult } from '../utils/toolResultContent.js';
import { tokenCounter } from '../services/TokenCounter.js';
import { ReadStateManager } from '../services/ReadStateManager.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { fileMutationCoordinator } from '../services/FileMutationCoordinator.js';
import { readFile } from 'node:fs/promises';
import { assertPathWithinAllowedDirectories, DirectoryTraversalError } from '../security/PathSecurity.js';

interface ToolInvocationState {
  callId?: string;
  abortSignal?: AbortSignal;
  executionContext?: ToolExecutionContext;
  params: Record<string, any>;
}

export interface ToolArgumentCompactionPolicy {
  /** Exact argument-object paths whose bulk is recoverable after success. */
  readonly payloadPaths: readonly (readonly string[])[];
  /** Evidence required before any payload is removed from the active window. */
  readonly durableReceipt: 'successful-tool-result';
}

export abstract class BaseTool {
  /**
   * Opt-in active-window compaction contract. The safe default is retention:
   * generic tools and plugins never lose arguments merely because a property
   * happens to be named "content" or "patch".
   */
  readonly argumentCompaction?: ToolArgumentCompactionPolicy;
  /**
   * Unique tool identifier (must be set by subclass)
   */
  abstract readonly name: string;

  /**
   * LLM-facing description of what the tool does
   */
  abstract readonly description: string;

  /**
   * What this tool can do to the local machine.
   *
   * Confirmation is computed from this declaration, never declared directly —
   * see `requiresConfirmation`. Declare the tool's maximum capability set; if
   * the risk varies per invocation, narrow it in `capabilitiesFor`.
   */
  abstract readonly capabilities: readonly ToolCapability[];

  /**
   * The shell command this invocation would run, or null if it runs none.
   *
   * Tools that execute a model-supplied command line declare it here so the
   * permission layer classifies the command itself — sensitivity tiering, trust
   * scoping, scheduled-run policy — instead of keying that policy on the tool's
   * name. Fixed-argv spawns (ripgrep, formatters) are not shell commands and
   * must keep returning null.
   */
  getShellCommand(_args: Record<string, any>): string | null {
    return null;
  }

  /**
   * The capabilities a specific invocation actually exercises.
   *
   * Defaults to the declared set. Override only when arguments change what the
   * tool does — `watch`, for example, runs a shell command for one condition
   * and merely stats a file for another.
   */
  capabilitiesFor(_args: Record<string, any>): readonly ToolCapability[] {
    return this.capabilities;
  }

  /**
   * Tools the model needs to act on the handle this result returned, such as
   * reading or stopping a background process. Their schemas are loaded with the
   * result, so using what was just created does not cost a discovery round trip.
   */
  companionTools(_result: ToolResult): readonly string[] {
    return [];
  }

  /**
   * Whether this invocation only stops work that the calling agent started.
   * Decided from the owning service's records, never from the arguments alone.
   */
  controlsOwnWork(_args: Record<string, any>, _agentId: string): boolean {
    return false;
  }

  /** Recovery contract used by the durable run journal. */
  effectFor(args: Record<string, any>): 'read_only' | 'idempotent' | 'non_idempotent' | 'reconcilable' {
    const capabilities = this.capabilitiesFor(args);
    if (
      capabilities.includes(ToolCapability.ShellExec) ||
      capabilities.includes(ToolCapability.RemoteEffect) ||
      capabilities.includes(ToolCapability.ProcessControl)
    ) {
      return 'non_idempotent';
    }
    if (capabilities.includes(ToolCapability.FsWrite)) return 'reconcilable';
    if (capabilities.includes(ToolCapability.AppStateWrite)) return 'idempotent';
    return 'read_only';
  }

  /**
   * Classify the observed outcome for durable-run recovery.
   *
   * A failed non-idempotent operation is unknown by default because a remote
   * or process-level failure may arrive after the effect was applied. Tools
   * may narrow a structured failure to `failed` when they directly observed a
   * definitive outcome.
   */
  effectOutcomeFor(args: Record<string, any>, result: ToolResult): 'succeeded' | 'failed' | 'unknown' {
    if (result.success) return 'succeeded';
    return this.effectFor(args) === 'non_idempotent' ? 'unknown' : 'failed';
  }

  /**
   * Whether an invocation must be confirmed by the user.
   *
   * Derived from declared capabilities so the gate lives in exactly one place.
   */
  requiresConfirmation(args: Record<string, any> = {}): boolean {
    return capabilitiesRequireConfirmation(this.capabilitiesFor(args));
  }

  /**
   * The tool's model-facing schema.
   *
   * Abstract because path authorization walks this schema: a tool that did not
   * supply one would silently present no path parameters to authorize.
   */
  abstract getFunctionDefinition(): FunctionDefinition;

  /**
   * Optional custom display name for UI presentation
   * If not set, the tool name will be auto-formatted (e.g., 'ls' -> 'Ls', 'read-file' -> 'Read File')
   */
  readonly displayName?: string;

  /**
   * Optional custom color for UI display
   * Overrides the status-based color (e.g., 'cyan', 'magenta', '#50fa7b')
   * Use for tools that need distinctive visual treatment
   */
  readonly displayColor?: string;

  /**
   * Optional custom icon for UI display
   * Replaces the status icon (→/✓/✗) with a custom Unicode character
   * Example: '✦' for cleanup tools, '⚡' for fast operations
   */
  readonly displayIcon?: string;

  /**
   * Whether to hide the tool name in display
   * When true, only shows the subtext (from formatSubtext) as the display line
   * Useful for "notice" style tools that show a message rather than "Tool Name · params"
   */
  readonly hideToolName: boolean = false;

  /**
   * Whether to suppress the standard execution animation
   * Set to true if tool manages its own display (e.g., AgentTool)
   */
  readonly suppressExecutionAnimation: boolean = false;

  /**
   * Whether this tool streams output during execution via emitOutputChunk()
   *
   * When true, the orchestrator will not emit a final TOOL_OUTPUT_CHUNK
   * with result.content, avoiding duplicate output in the UI.
   */
  readonly streamsOutput: boolean = false;

  /**
   * Whether this tool should appear in the conversation UI
   * Set to false for tools that should be hidden from chat
   * (e.g., todo/status tools)
   */
  readonly visibleInChat: boolean = true;

  /**
   * Whether this tool is a transparent wrapper in the UI.
   */
  readonly isTransparentWrapper: boolean = false;

  /**
   * Whether this tool's agent should persist in the pool (if applicable)
   * Set to true for agent-based tools that should keep agents alive for follow-up questions
   * Set to false for tools that should fully cleanup agents after execution
   * Default: false (full cleanup)
   */
  readonly persistAgent: boolean = false;

  /**
   * Whether this tool should hide its output in the UI
   * Set to true for tools where output is not useful to display (e.g., file edits shown via diff)
   * Default: false
   */
  readonly hideOutput: boolean = false;

  /**
   * Whether this tool should always show its full output without truncation
   * Set to true for tools whose output must be displayed completely (e.g., user questions/answers)
   * When true:
   * - Output is shown even when called from delegated agents (ignores hasAgentAncestor)
   * - Output is never truncated regardless of length
   * IMPORTANT: Cannot be true if hideOutput is true
   * Default: false
   */
  readonly alwaysShowFullOutput: boolean = false;

  /**
   * Whether this tool should collapse its children when complete
   * Set to true for tools that should hide their output/children after completion
   * (e.g., subagents that should show only their summary line)
   */
  readonly shouldCollapse: boolean = false;

  /**
   * Optional usage guidance to inject into the agent's system prompt
   * Use this to provide examples and instructions about when/how to use this tool
   * Example: "When answering questions about current information, always verify by searching first."
   */
  readonly usageGuidance?: string;

  /**
   * Optional plugin name for plugin-provided tools
   * Set by ExecutableToolWrapper to identify the source plugin
   */
  readonly pluginName?: string;

  /**
   * Whether this plugin is linked (dev mode)
   * Linked plugins show verbose output and errors in the UI
   * Set by ExecutableToolWrapper for plugins installed via symlink
   */
  readonly isLinkedPlugin?: boolean;

  /**
   * Delegates cannot discover or execute tools marked mainAgentOnly.
   *
   */
  readonly mainAgentOnly: boolean = false;

  /**
   * Whether this tool is exploratory in nature (reads/searches files without modifying them)
   *
   * Exploratory tools are used for investigating codebases through reading and searching.
   * Examples: read, grep, glob, ls, tree
   *
   * Default: false
   */
  readonly isExploratoryTool: boolean = false;

  /**
   * Whether this tool supports interactive forms
   */
  readonly supportsInteractiveForm: boolean = false;

  /**
   * Static form schema (if declared statically rather than dynamically)
   */
  readonly formSchema?: FormSchema;

  /**
   * Activity stream for emitting events
   */
  protected activityStream: ActivityStream;

  /**
   * FormManager for interactive form requests (injected by ToolManager)
   */
  protected formManager?: FormManager;

  /** Per-call state for shared tool instances. */
  private readonly invocationState = new AsyncLocalStorage<ToolInvocationState>();

  constructor(activityStream: ActivityStream) {
    this.activityStream = activityStream;
  }

  /**
   * Validate tool configuration. Called by ToolManager during registration.
   * @throws Error if tool has invalid configuration
   */
  validateConfiguration(): void {
    if (this.hideOutput && this.alwaysShowFullOutput) {
      throw new Error(`Tool "${this.name}" cannot have both hideOutput and alwaysShowFullOutput set to true`);
    }
  }

  /**
   * Set the FormManager for interactive forms
   * Called by ToolManager during tool registration
   */
  setFormManager(formManager: FormManager): void {
    this.formManager = formManager;
  }

  /**
   * Current tool call ID (set by ToolOrchestrator for streaming output)
   */
  protected get currentCallId(): string | undefined {
    return this.invocationState.getStore()?.callId;
  }

  /**
   * Current abort signal (set during execute for access in executeImpl)
   */
  protected get currentAbortSignal(): AbortSignal | undefined {
    return this.invocationState.getStore()?.abortSignal;
  }

  /**
   * Current execution context (set during execute for access in executeImpl)
   */
  protected get currentExecutionContext(): ToolExecutionContext | undefined {
    return this.invocationState.getStore()?.executionContext;
  }

  protected get currentParams(): Readonly<Record<string, any>> {
    return this.invocationState.getStore()?.params ?? {};
  }

  /** Run preview logic with the same invocation isolation as execution. */
  async runPreview(args: any, callId?: string, executionContext?: ToolExecutionContext): Promise<void> {
    await this.validateFilesystemArgs(args);
    await this.invocationState.run({ callId, executionContext, params: {} }, () => this.previewChanges(args, callId));
  }

  /**
   * Preview changes before execution (e.g., show diff for file edits)
   *
   * Called by ToolOrchestrator BEFORE permission checks, allowing users
   * to see what will change before authorizing the operation.
   *
   * Override this in tools that modify files to emit diff previews.
   *
   * @param args - Tool-specific parameters
   * @param callId - Tool call ID for event emission
   */
  async previewChanges(_args: any, _callId?: string): Promise<void> {
    // Default: no preview
    // Override in subclasses that need to show previews
  }

  /**
   * Execute the tool with the given arguments
   *
   * Event emission for START/END/ERROR is handled by ToolOrchestrator.
   * Tools can emit OUTPUT_CHUNK events for real-time streaming using currentCallId.
   *
   * @param args - Tool-specific parameters
   * @param callId - Tool call ID from ToolOrchestrator (for streaming output)
   * @param abortSignal - Optional AbortSignal for interrupting tool execution
   * @param isUserInitiated - Internal flag indicating user-initiated execution (not visible to model)
   * @param isContextFile - Internal flag indicating context file read (not visible to model)
   * @param executionContext - Optional execution context with scoped resources
   * @returns Tool result dictionary
   */
  async execute(
    args: any,
    callId?: string,
    abortSignal?: AbortSignal,
    isUserInitiated: boolean = false,
    isContextFile: boolean = false,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult> {
    return this.invocationState.run({ callId, abortSignal, executionContext, params: {} }, async () => {
      try {
        await this.validateFilesystemArgs(args);
        if (abortSignal?.aborted) {
          throw new Error('AbortError: Tool execution was interrupted');
        }

        return await this.executeImpl(args, callId, isUserInitiated, isContextFile, executionContext);
      } catch (error) {
        if (error instanceof DirectoryTraversalError) {
          return this.formatErrorResponse(error.message, 'security_error');
        }
        if (error instanceof Error && (error.message?.includes('AbortError') || abortSignal?.aborted)) {
          return this.formatErrorResponse('Tool execution interrupted by user', 'interrupted');
        }

        return this.formatErrorResponse(formatError(error), 'system_error');
      } finally {
        this.releasePreparedInvocation(args);
      }
    });
  }

  /**
   * Authorize every argument the tool's schema marks as `format: 'local-path'`.
   *
   * Driven by the declaration rather than by parameter naming, so a tool cannot
   * escape path authorization by calling its parameter something unexpected.
   */
  private async validateFilesystemArgs(args: Record<string, any>): Promise<void> {
    const { parameters } = this.getFunctionDefinition().function;
    // Paths the user named in their own message are readable, never writable:
    // the grant applies only when this invocation does nothing but read.
    const capabilities = this.capabilitiesFor(args);
    const readOnly = capabilities.length > 0 && capabilities.every(c => c === ToolCapability.FsRead);
    for (const candidate of collectLocalPaths(args, parameters)) {
      await assertPathWithinAllowedDirectories(candidate, { access: readOnly ? 'read' : 'write' });
    }
  }

  /** Release invocation-local preparation on success, failure, denial, or cancellation. */
  releasePreparedInvocation(_args: Record<string, unknown>): void {}

  /**
   * Optional argument validation
   *
   * Validates tool-specific arguments before execution.
   * Called by ToolValidator during argument validation phase.
   *
   * @param _args - Tool-specific parameters
   * @returns ValidationResult with valid=false if validation fails, or null if validation passes
   */
  validateArgs(
    _args: Record<string, unknown>
  ): { valid: boolean; error?: string; error_type?: string; suggestion?: string } | null {
    // Default: no validation
    return null;
  }

  /**
   * Optional validation before permission request
   *
   * Called BEFORE permission is requested for tools that require confirmation.
   * This allows tools to fail fast on invalid states (e.g., stale content, no changes)
   * without prompting the user for permission first.
   *
   * @param _args - Tool-specific parameters
   * @returns ToolResult with success=false if validation fails, or null if validation passes
   */
  async validateBeforePermission(_args: any, _executionContext?: ToolExecutionContext): Promise<ToolResult | null> {
    // Default: no pre-permission validation
    return null;
  }

  /**
   * Abstract implementation method - subclasses must implement this
   * @param args - Tool-specific parameters
   * @param toolCallId - Tool call ID (optional)
   * @param isUserInitiated - Internal flag for user-initiated execution (optional, defaults to false)
   * @param isContextFile - Internal flag for context file read (optional, defaults to false)
   */
  protected abstract executeImpl(
    args: any,
    toolCallId?: string,
    isUserInitiated?: boolean,
    isContextFile?: boolean,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult>;

  /**
   * Get the service registry for the current tool execution.
   *
   * Tool calls from delegated agents may carry a scoped registry so services can
   * resolve through that agent's execution context before falling back globally.
   */
  protected getExecutionRegistry(executionContext?: ToolExecutionContext): Pick<ServiceRegistry, 'get'> {
    return (
      executionContext?.registryScope ?? this.currentExecutionContext?.registryScope ?? ServiceRegistry.getInstance()
    );
  }

  /**
   * Get the read/cache ownership scope for the current tool execution.
   *
   * Prefer the explicit agent instance ID passed by ToolOrchestrator. Fall back to
   * the execution registry's agent for direct tool invocations, then to a default
   * scope for tests and non-agent contexts.
   */
  protected getReadScopeId(executionContext?: ToolExecutionContext): string {
    const explicitAgentId = executionContext?.agentId ?? this.currentExecutionContext?.agentId;
    if (typeof explicitAgentId === 'string' && explicitAgentId.length > 0) {
      return explicitAgentId;
    }

    const registry = this.getExecutionRegistry(executionContext);
    const currentAgent = registry.get('agent');
    const registryAgentId = currentAgent?.getInstanceId?.();
    if (typeof registryAgentId === 'string' && registryAgentId.length > 0) {
      return registryAgentId;
    }

    return 'default';
  }

  /** Output admission ceiling for tools that retain complete structured records. */
  protected getOutputTokenAllowance(fallback: number, executionContext?: ToolExecutionContext): number {
    const context = executionContext ?? this.currentExecutionContext;
    const published = this.getExecutionRegistry(context).get('context_budget')?.get(this.getReadScopeId(context));
    const assigned = this.currentCallId
      ? context?.outputBudget?.maxResultTokensByCallId.get(this.currentCallId)
      : undefined;
    return Math.min(published?.maxToolResultTokens ?? fallback, assigned ?? Infinity);
  }

  /** Grant complete-result retention only after the model-facing payload fits. */
  protected admitCompleteResult<T extends ToolResult>(result: T, maxTokens: number): T | null {
    if (tokenCounter.count(renderToolResult(result)) > maxTokens) return null;
    return { ...result, _non_truncatable: true };
  }

  /**
   * Emit an event to the activity stream.
   *
   * Prefers the scoped stream the orchestrator supplied for the current execution
   * (via ToolExecutionContext) so a sub-agent's events route to its own isolated
   * stream. Tool instances are shared singletons that captured the root stream at
   * construction, so without this a sub-agent's streaming output would leak to the
   * main conversation. Falls back to the construction-time stream when emitting
   * outside an execution context.
   */
  protected emitEvent(event: ActivityEvent): void {
    const stream = this.currentExecutionContext?.activityStream ?? this.activityStream;
    stream.emit(event);
  }

  /**
   * Emit a chunk of output (for streaming tools like bash)
   * Uses currentCallId set by ToolOrchestrator
   */
  protected emitOutputChunk(chunk: string): void {
    if (!this.currentCallId) {
      logger.warn(`[${this.name}] Cannot emit output chunk: no currentCallId set`);
      return;
    }

    this.emitEvent({
      id: this.currentCallId,
      type: ActivityEventType.TOOL_OUTPUT_CHUNK,
      timestamp: Date.now(),
      data: {
        toolName: this.name,
        chunk,
      },
    });
  }

  /**
   * Request a form from the user during tool execution.
   * Returns the form data when user submits.
   * Throws FormCancelledError if user cancels.
   *
   * @param schema - Form schema defining fields
   * @param initialValues - Optional initial values for fields
   * @returns Promise resolving to form data
   */
  protected async requestForm(schema: FormSchema, initialValues?: Record<string, any>): Promise<Record<string, any>> {
    if (!this.formManager) {
      throw new Error('FormManager not available - cannot request form');
    }
    return this.formManager.requestForm(this.name, schema, initialValues, this.currentCallId);
  }

  /**
   * Emit a diff preview for file changes
   * Shows user what will change before applying modifications
   */
  protected emitDiffPreview(
    oldContent: string,
    newContent: string,
    filePath: string,
    operationType: 'apply-patch' | 'write' | 'format' = 'apply-patch',
    editsCount?: number,
    combined?: { patch: string; fileCount: number }
  ): void {
    if (!this.currentCallId) {
      logger.warn(`[${this.name}] Cannot emit diff preview: no currentCallId set`);
      return;
    }

    this.emitEvent({
      id: this.currentCallId,
      type: ActivityEventType.DIFF_PREVIEW,
      timestamp: Date.now(),
      data: {
        toolName: this.name,
        oldContent,
        newContent,
        filePath,
        operationType,
        editsCount,
        ...combined,
      },
    });
  }

  /**
   * Helper for safely generating and emitting a diff preview
   * Catches errors silently to avoid disrupting the preview flow
   *
   * @param filePath - Path to the file being modified
   * @param generatePreview - Async function that reads file and generates preview content
   * @param operationType - Type of operation being performed
   * @param editsCount - Optional number of edits being applied
   */
  protected async safelyEmitDiffPreview(
    filePath: string,
    generatePreview: () => Promise<{ oldContent: string; newContent: string }>,
    operationType: 'apply-patch' | 'write' | 'format' = 'apply-patch',
    editsCount?: number
  ): Promise<void> {
    try {
      const { oldContent, newContent } = await generatePreview();
      this.emitDiffPreview(oldContent, newContent, filePath, operationType, editsCount);
    } catch {
      // Silently fail preview - let actual execute handle errors
    }
  }

  /**
   * Capture parameters for error context
   *
   * Should be called at the beginning of executeImpl to capture
   * the parameters for enhanced error reporting.
   *
   * @param params - Parameters to capture
   */
  protected captureParams(params: Record<string, any>): void {
    // Filter out None/undefined values and empty objects/arrays
    const filtered: Record<string, any> = {};
    for (const [key, value] of Object.entries(params)) {
      if (
        value !== undefined &&
        value !== null &&
        !(Array.isArray(value) && value.length === 0) &&
        !(typeof value === 'object' && Object.keys(value).length === 0)
      ) {
        filtered[key] = value;
      }
    }
    const state = this.invocationState.getStore();
    if (!state) {
      throw new Error(`${this.name}: captureParams() called outside an invocation`);
    }
    state.params = filtered;
  }

  /**
   * Format a standard error response.
   *
   * The human/model-readable error is stored once. Tool identity and arguments
   * remain structured in error_details so transport serialization does not
   * duplicate potentially large commands, paths, or diagnostics.
   *
   * @param errorMessage - The error message
   * @param errorType - Type of error (user_error, system_error, permission_error, validation_error, security_error)
   * @param suggestion - Optional suggestion for resolving the error
   * @param additionalFields - Additional custom fields to include in the response
   * @returns Formatted error response
   */
  protected formatErrorResponse(
    errorMessage: string,
    errorType: ErrorType = 'general',
    suggestion?: string,
    additionalFields?: Record<string, any>
  ): ToolResult {
    const result: ToolResult = {
      success: false,
      error: errorMessage,
      error_type: errorType,

      // Structured context; the message itself lives only in `error`.
      error_details: {
        tool_name: this.name,
        parameters: Object.keys(this.currentParams).length > 0 ? { ...this.currentParams } : undefined,
        suggestion: suggestion,
      },

      ...additionalFields,
    };

    if (suggestion) {
      result.suggestion = suggestion;
    }

    return result;
  }

  /**
   * Format a standard success response
   *
   * @param fields - Fields to include in the response
   * @returns Formatted success response
   */
  protected formatSuccessResponse(fields: Record<string, any>): ToolResult {
    return {
      success: true,
      error: '',
      ...fields,
    };
  }

  /**
   * Format an internal response (available to LLM but not displayed to user)
   *
   * Used by tools that handle their own user display (like agent tool).
   *
   * @param fields - Fields to include in the response
   * @returns Formatted internal response
   */
  protected formatInternalResponse(fields: Record<string, any>): ToolResult {
    return {
      success: true,
      error: '',
      _internal_only: true,
      ...fields,
    };
  }

  /**
   * Get truncation guidance for this tool
   *
   * Provides tool-specific instructions to the LLM on how to narrow down
   * output when results are truncated due to length or context limits.
   *
   * Override this in subclasses to provide specific guidance.
   *
   * @returns Guidance string for handling truncated output
   */
  getTruncationGuidance(): string {
    return 'Consider narrowing the scope of your query or using filters';
  }

  /**
   * Get estimated typical output size in tokens
   *
   * Provides an estimate of how many tokens this tool typically produces.
   * Used for context planning and capacity estimation.
   *
   * Override this in subclasses to provide accurate estimates.
   *
   * @returns Estimated output size in tokens
   */
  getEstimatedOutputSize(): number {
    return TOOL_OUTPUT_ESTIMATES.DEFAULT;
  }

  /**
   * Format the full tool output for persistence to disk when the LLM-facing
   * result must be truncated. This should return the artifact a model can
   * inspect directly with read, grep, tail, sed, or other text tools.
   * Return null when the result contains no independently readable artifact.
   *
   * Tools with richer execution streams should override this method.
   */
  getPersistableOutput(result: ToolResult | string): string | null {
    if (typeof result === 'string') {
      return result;
    }

    if (typeof result.content === 'string') {
      return result.content;
    }

    // Failure envelopes are transport metadata, not readable artifacts. Persist
    // the underlying diagnostic once instead of a JSON object that repeats the
    // same message, parameters, and suggestion across several fields.
    if (!result.success) {
      if (typeof result.error === 'string') {
        return result.error;
      }
    }

    try {
      // Persist structured payload data, never the transport envelope. Control
      // fields describe delivery and execution; they are not part of the
      // artifact a model should inspect with read/grep.
      const payload = toModelToolResult({ ...result }) as Record<string, unknown>;
      for (const key of [
        'success',
        'error',
        'error_type',
        'error_details',
        'suggestion',
        'system_reminder',
        'system_reminder_persist',
      ]) {
        delete payload[key];
      }
      for (const key of Object.keys(payload)) {
        if (key.startsWith('_')) delete payload[key];
      }
      return Object.keys(payload).length > 0 ? JSON.stringify(payload, null, 2) : null;
    } catch {
      return null;
    }
  }

  /**
   * Format subtext for display in the UI
   *
   * This method can be overridden by individual tools to provide
   * custom subtext formatting based on their arguments. The subtext
   * appears dimmed after the tool name in the UI.
   *
   * Default implementation: returns the description parameter if present.
   *
   * @param args - Tool arguments passed to execute()
   * @param _result - Optional tool result for post-execution data (e.g., actual line counts)
   * @returns Formatted subtext string or null if no subtext should be shown
   */
  formatSubtext(args: Record<string, any>, _result?: any): string | null {
    return args.description || null;
  }

  /**
   * Path of the file the subtext refers to, so the UI can turn the file name
   * it shows into a clickable link. Return null when the subtext names no
   * single file.
   *
   * Default implementation: the `file_path` argument when present.
   */
  subtextFilePath(args: Record<string, any>): string | null {
    return defaultSubtextFilePath(args);
  }

  /**
   * Get list of parameter names that are shown in subtext
   *
   * These parameters will be filtered from the args preview in the UI
   * to avoid showing the same information twice (once in subtext, once in args).
   *
   * Default implementation: returns ['description'] since that's the default subtext parameter.
   *
   * Override this in tools that show additional parameters in their subtext
   * (e.g., BashTool shows 'command', ReadTool shows 'file_path').
   *
   * @returns Array of parameter names that are displayed in subtext
   */
  getSubtextParameters(): string[] {
    return ['description'];
  }

  /**
   * Get a preview of the tool result for display
   *
   * This method can be overridden by individual tools to provide
   * custom preview formatting for their specific result structure.
   *
   * @param result - The tool execution result
   * @param maxLines - Maximum number of lines to return
   * @returns List of preview lines to display (without indentation)
   */
  getResultPreview(result: ToolResult, maxLines: number = 3): string[] {
    // Skip internal-only results
    if (result._internal_only) {
      return [];
    }

    // Handle error results
    if (!result.success) {
      const lines = [`Error: ${result.error}`];
      if (result.suggestion) {
        lines.push(`Suggestion: ${result.suggestion}`);
      }
      return lines;
    }

    // Try common content fields. display_content (the user-facing rendering) wins
    // over content so previews stay consistent with the rest of the display path.
    if (result.display_content === '') return [];
    const contentFields = ['display_content', 'content', 'output', 'result', 'data'];
    for (const field of contentFields) {
      if (result[field]) {
        const content = String(result[field]);
        const lines = content.split('\n').slice(0, maxLines);
        if (content.split('\n').length > maxLines) {
          lines.push('...');
        }
        return lines;
      }
    }

    // Default: show first few fields
    const entries = Object.entries(result)
      .filter(([key]) => !['success', 'error'].includes(key))
      .slice(0, maxLines);

    if (entries.length === 0) {
      return ['Success'];
    }

    return entries.map(([key, value]) => {
      const valueStr =
        typeof value === 'string'
          ? value.length > TEXT_LIMITS.TOOL_PARAM_VALUE_MAX
            ? value.substring(0, TEXT_LIMITS.TOOL_PARAM_VALUE_MAX - TEXT_LIMITS.ELLIPSIS_LENGTH) + '...'
            : value
          : JSON.stringify(value);
      return `${key}: ${valueStr}`;
    });
  }

  /**
   * Capture a file operation as a patch for undo functionality
   *
   * Call this after successfully performing a file modification to enable undo.
   *
   * @param operationType - Type of operation (write, apply-patch, delete)
   * @param filePath - Path to the file being modified
   * @param originalContent - Original content before modification
   * @param newContent - New content after modification (undefined for delete)
   * @returns Patch number if successful, null otherwise
   */
  protected async captureOperationPatch(
    operationType: string,
    filePath: string,
    originalContent: string,
    newContent?: string
  ): Promise<number | null> {
    try {
      const registry = ServiceRegistry.getInstance();
      const patchManager = registry.get('patch_manager');

      if (!patchManager) {
        // PatchManager not registered - this is fine, just means undo is disabled
        return null;
      }

      const patchNumber = await patchManager.captureOperation(operationType, filePath, originalContent, newContent);

      if (patchNumber !== null) {
        logger.debug(`[${this.name}] Captured ${operationType} operation as patch ${patchNumber}`);
      }

      return patchNumber;
    } catch (error) {
      // Silently handle errors - patch capture should never break the tool
      logger.error(`[${this.name}] Failed to capture patch:`, error);
      return null;
    }
  }

  /**
   * Publish edits to existing files together: every file must still hold the
   * content the edit was prepared from, and a failure part way restores the
   * files already written.
   *
   * Writes the files, transforms existing read evidence, captures a patch for each, and generates their diffs.
   */
  protected async finalizeEdits(
    edits: ReadonlyArray<{
      absolutePath: string;
      originalContent: string;
      modifiedContent: string;
      editRanges?: Array<{ oldStart: number; oldEnd: number; newStart: number; newEnd: number }>;
    }>,
    options: {
      operationType: string;
      readStateManager: ReadStateManager | null;
      executionContext?: ToolExecutionContext;
      abortSignal?: AbortSignal;
    }
  ): Promise<Array<{ patchNumber: number | null; diff: string }>> {
    const { operationType, readStateManager, executionContext } = options;
    const readScopeId = this.getReadScopeId(executionContext);
    const cacheRegistry = this.getExecutionRegistry(executionContext);

    return fileMutationCoordinator.runAll(edits.map(edit => edit.absolutePath), async () => {
      for (const { absolutePath, originalContent } of edits) {
        const currentContent = await readFile(absolutePath);
        if (!currentContent.equals(Buffer.from(originalContent, 'utf8'))) {
          throw new Error(`File changed while ${this.name} was preparing the edit. Re-read ${absolutePath} and retry.`);
        }
      }
      options.abortSignal?.throwIfAborted();
      await this.writeAllOrRestore(edits);

      const published: Array<{ patchNumber: number | null; diff: string }> = [];
      for (const { absolutePath, originalContent, modifiedContent, editRanges } of edits) {
        const patchNumber = await this.captureOperationPatch(
          operationType,
          absolutePath,
          originalContent,
          modifiedContent
        );

        // Mutation and evidence/cache publication are one serialized state
        // transition. A second writer must never observe the new bytes while the
        // first writer's stale read state is still installed.
        if (readStateManager) {
          if (editRanges) {
            readStateManager.applyEdit(absolutePath, editRanges, readScopeId);
          } else {
            readStateManager.clearFile(absolutePath);
          }
        }
        cacheRegistry.get('read_cache')?.invalidate(absolutePath);
        published.push({ patchNumber, diff: createUnifiedDiff(originalContent, modifiedContent, absolutePath) });
      }
      return published;
    });
  }

  private async writeAllOrRestore(
    edits: ReadonlyArray<{ absolutePath: string; originalContent: string; modifiedContent: string }>
  ): Promise<void> {
    const written: typeof edits[number][] = [];
    try {
      for (const edit of edits) {
        await atomicWriteFile(edit.absolutePath, edit.modifiedContent);
        written.push(edit);
      }
    } catch (error) {
      const unrestored: string[] = [];
      for (const { absolutePath, originalContent } of written.reverse()) {
        await atomicWriteFile(absolutePath, originalContent).catch(() => unrestored.push(absolutePath));
      }
      if (!unrestored.length) throw error;
      throw new Error(
        `${formatError(error)}. These files were already changed and could not be restored: ${unrestored.join(', ')}`,
        { cause: error }
      );
    }
  }
}

// Export FormCancelledError for tools to catch
export { FormCancelledError };

/**
 * The file a tool's subtext refers to when the tool declares nothing more
 * specific: its `file_path` argument.
 */
export function defaultSubtextFilePath(args: Record<string, any>): string | null {
  return typeof args.file_path === 'string' && args.file_path.length > 0 ? args.file_path : null;
}
