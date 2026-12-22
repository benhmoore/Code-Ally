/**
 * ToolResultManager - Context-aware tool result processing
 *
 * Responsibilities:
 * - Process tool results with progressive truncation based on context usage
 * - Track tool usage statistics for estimation
 * - Calculate remaining tool call capacity
 * - Generate context status messages for the model
 * - Provide configurable token limits for each truncation level
 *
 * Based on Python implementation: code_ally/agent/tool_result_manager.py
 */

import { TokenManager } from '../agent/TokenManager.js';
import { ConfigManager } from './ConfigManager.js';
import { ToolManager } from '../tools/ToolManager.js';
import { ToolResultPersistence } from './ToolResultPersistence.js';
import { ServiceRegistry } from './ServiceRegistry.js';
import { CONTEXT_THRESHOLDS, TOOL_OUTPUT_ESTIMATES } from '../config/toolDefaults.js';
import { BUFFER_SIZES, TOKEN_MANAGEMENT } from '../config/constants.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { renderToolResult } from '../utils/toolResultContent.js';

/** Runtime output policy is separate from the model-visible result payload. */
export interface ToolResultProcessingOptions {
  maxTokens?: number;
  allowTruncation?: boolean;
}

/**
 * Truncation level definitions (for warning messages)
 */
type TruncationLevel = 'normal' | 'moderate' | 'aggressive' | 'critical';

/**
 * Truncation level thresholds (context usage percentage)
 */
interface TruncationLevels {
  [key: string]: { min: number; max: number };
}

/**
 * Tool usage statistics
 */
interface ToolStats {
  callCount: number;
  totalTokens: number;
}

/**
 * ToolResultManager provides context-aware tool result processing
 */
export class ToolResultManager {
  // Truncation levels for warning severity (context usage percentage)
  private static readonly TRUNCATION_LEVELS: TruncationLevels = {
    normal: { min: 0, max: CONTEXT_THRESHOLDS.NORMAL },
    moderate: { min: CONTEXT_THRESHOLDS.NORMAL, max: CONTEXT_THRESHOLDS.WARNING },
    aggressive: { min: CONTEXT_THRESHOLDS.WARNING, max: CONTEXT_THRESHOLDS.CRITICAL },
    critical: { min: CONTEXT_THRESHOLDS.CRITICAL, max: CONTEXT_THRESHOLDS.MAX_PERCENT },
  };

  private tokenManager: TokenManager;
  private toolManager?: ToolManager;
  private persistence?: ToolResultPersistence;
  private maxContextPercent: number; // Maximum percentage of remaining context per tool result
  private minTokens: number; // Minimum tokens even when context is very full
  private toolUsageStats: Map<string, ToolStats> = new Map();

  /**
   * Create a new ToolResultManager
   *
   * @param tokenManager TokenManager instance for context tracking
   * @param configManager Optional ConfigManager for customizable limits
   * @param toolManager Optional ToolManager for accessing tool metadata
   */
  constructor(tokenManager: TokenManager, configManager?: ConfigManager, toolManager?: ToolManager) {
    this.tokenManager = tokenManager;
    this.toolManager = toolManager;

    // Load configurable limits from config
    if (configManager) {
      this.maxContextPercent =
        (configManager.getValue('tool_result_max_context_percent') as number) ||
        DEFAULT_CONFIG.tool_result_max_context_percent;
      this.minTokens =
        (configManager.getValue('tool_result_min_tokens') as number) ||
        DEFAULT_CONFIG.tool_result_min_tokens;
    } else {
      this.maxContextPercent = DEFAULT_CONFIG.tool_result_max_context_percent;
      this.minTokens = DEFAULT_CONFIG.tool_result_min_tokens;
    }
  }

  /**
   * Set the persistence service for saving large tool outputs to disk
   */
  setPersistence(persistence: ToolResultPersistence): void {
    this.persistence = persistence;
  }

  /**
   * Update truncation limits at runtime.
   */
  setLimits(config: { maxContextPercent?: number; minTokens?: number }): void {
    if (typeof config.maxContextPercent === 'number') {
      this.maxContextPercent = config.maxContextPercent;
    }
    if (typeof config.minTokens === 'number') {
      this.minTokens = config.minTokens;
    }
  }

  /**
   * Process tool result with context-aware truncation
   *
   * @param toolName Name of the tool that generated the result
   * @param rawResult The raw tool result string or ToolResult object
   * @param toolCallId Optional tool call ID for persisting large outputs
   * @param options Output retention policy and optional shared-batch ceiling
   * @returns Processed (potentially truncated) tool result
   */
  async processToolResult(
    toolName: string,
    rawResult: string | any,
    toolCallId?: string,
    options: ToolResultProcessingOptions = {},
  ): Promise<string> {
    if (!rawResult) {
      return '';
    }

    const resultString = typeof rawResult === 'string' ? rawResult : renderToolResult(rawResult);

    if (!resultString || resultString.length === 0) {
      return resultString;
    }

    // Update tool usage statistics
    const actualTokens = this.tokenManager.estimateTokens(resultString);
    this.updateToolStats(toolName, actualTokens);

    // If result is marked as non-truncatable, never truncate it
    if (options.allowTruncation === false) {
      return resultString;
    }

    // Calculate dynamic max tokens based on remaining context
    const remainingTokens = this.getRemainingContextBudget();
    const dynamicMaxTokens = Math.floor(remainingTokens * this.maxContextPercent);
    const contextAwareMaxTokens = Math.max(dynamicMaxTokens, this.minTokens);
    const maxTokens = options.maxTokens === undefined
      ? contextAwareMaxTokens
      : Math.max(1, Math.min(contextAwareMaxTokens, Math.floor(options.maxTokens)));

    // Get current context level for warning severity
    const contextPct = this.tokenManager.getContextUsagePercentage();
    const truncationLevel = this.getTruncationLevel(contextPct);

    // Apply truncation if needed
    if (actualTokens <= maxTokens) {
      return resultString;
    }

    const persistedContent = this.getPersistableOutput(toolName, rawResult);

    // Persist full output to disk if persistence is available
    let persistedPath: string | null = null;
    if (this.persistence && toolCallId && persistedContent !== null) {
      // Do not advertise an artifact until it is durably available to read.
      persistedPath = await this.persistence.persistResult(toolCallId, persistedContent);
    }

    // Calculate percentage kept for the warning
    const percentageKept = Math.round((maxTokens / actualTokens) * 100);

    // Generate tool-specific truncation notice with percentage
    const notice = this.getTruncationNotice(toolName, truncationLevel, percentageKept);
    const persistenceNote = persistedPath
      ? `\n[Full output saved to: ${persistedPath}]\n[Search the saved output with grep, or read the needed range using offset and limit]`
      : '';
    const fullNotice = notice + persistenceNote;
    const noticeTokens = this.tokenManager.estimateTokens(fullNotice);
    let contentTokens = maxTokens - noticeTokens;

    // Ensure we don't go negative
    if (contentTokens < BUFFER_SIZES.MIN_CONTENT_TOKENS) {
      contentTokens = Math.floor(maxTokens / 2);
      const percentKept = Math.round((contentTokens / actualTokens) * 100);
      const minimalNotice = `\n\n⚠️ WARNING: Output truncated to ${percentKept}% - CONTENT BELOW IS INCOMPLETE due to context limits` + persistenceNote;
      const minimalTokens = this.tokenManager.estimateTokens(minimalNotice);
      contentTokens = maxTokens - minimalTokens;

      // Persisted artifacts retain a balanced head/tail preview.
      const truncatedResult = persistedPath && persistedContent !== null
        ? this.formatPersistedPreview(rawResult, persistedContent, contentTokens)
        : this.tokenManager.truncateContentToTokens(resultString, contentTokens);
      return this.preferSmallerResult(
        resultString,
        minimalNotice + '\n' + truncatedResult,
        options.maxTokens === undefined ? undefined : maxTokens,
      );
    }

    // Persisted artifacts retain a balanced head/tail preview.
    const truncatedResult = persistedPath && persistedContent !== null
      ? this.formatPersistedPreview(rawResult, persistedContent, contentTokens)
      : this.tokenManager.truncateContentToTokens(resultString, contentTokens);
    return this.preferSmallerResult(
      resultString,
      fullNotice + '\n' + truncatedResult,
      options.maxTokens === undefined ? undefined : maxTokens,
    );
  }

  /** Truncation is useful only when its complete representation is smaller. */
  private preferSmallerResult(original: string, candidate: string, hardMaxTokens?: number): string {
    const preferred = this.tokenManager.estimateTokens(candidate) < this.tokenManager.estimateTokens(original)
      ? candidate
      : original;
    return hardMaxTokens === undefined
      ? preferred
      : this.tokenManager.truncateContentToTokens(preferred, hardMaxTokens);
  }

  private getPersistableOutput(toolName: string, rawResult: string | any): string | null {
    const tool = this.toolManager?.getTool(toolName);
    if (tool) return tool.getPersistableOutput(rawResult);
    return typeof rawResult === 'string' ? rawResult : null;
  }

  private formatPersistedPreview(rawResult: unknown, content: string, maxTokens: number): string {
    const summary = this.formatResultSummary(rawResult);
    const summaryPrefix = summary ? `${summary}\n` : '';
    const complete = summaryPrefix + content;
    if (this.tokenManager.estimateTokens(complete) <= maxTokens) return complete;

    const omission = '\n[... middle omitted; complete output is in the saved file ...]\n';
    const fixedTokens = this.tokenManager.estimateTokens(summaryPrefix + omission);
    const available = Math.max(2, maxTokens - fixedTokens);
    const headBudget = Math.max(1, Math.floor(available / 2));
    const tailBudget = Math.max(1, available - headBudget);
    const head = this.tokenManager.truncateContentToTokens(content, headBudget);
    const tail = this.truncateTailToTokens(content, tailBudget);
    return summaryPrefix + head + omission + tail;
  }

  private formatResultSummary(rawResult: unknown): string {
    if (!rawResult || typeof rawResult !== 'object') return '';
    const result = rawResult as Record<string, unknown>;
    const fields: string[] = [];
    if (typeof result.success === 'boolean') fields.push(`success=${result.success}`);
    if (typeof result.return_code === 'number' || result.return_code === null) {
      fields.push(`return_code=${String(result.return_code)}`);
    }
    if (typeof result.error_type === 'string') fields.push(`error_type=${result.error_type}`);
    if (typeof result.error === 'string' && result.error) fields.push(`error=${JSON.stringify(result.error)}`);
    return fields.length > 0 ? `[Tool result: ${fields.join(', ')}]` : '';
  }

  private truncateTailToTokens(content: string, maxTokens: number): string {
    if (this.tokenManager.estimateTokens(content) <= maxTokens) return content;
    let low = 0;
    let high = content.length;
    let best = content.length;
    while (low <= high) {
      const start = Math.floor((low + high) / 2);
      const candidate = content.slice(start);
      if (this.tokenManager.estimateTokens(candidate) <= maxTokens) {
        best = start;
        high = start - 1;
      } else {
        low = start + 1;
      }
    }
    return content.slice(best);
  }

  /**
   * Get tool-specific truncation notice with guidance
   *
   * @param toolName Name of the tool
   * @param truncationLevel Current truncation level
   * @param percentageKept Percentage of original result kept (1-100)
   * @returns Formatted truncation notice
   */
  private getTruncationNotice(toolName: string, truncationLevel: TruncationLevel, percentageKept: number): string {
    const toolGuidance = this.getToolSpecificGuidance(toolName);

    // Create clear, prominent warning at the top
    let warning: string;
    if (truncationLevel === 'critical') {
      warning = `⚠️ CRITICAL: Output truncated to ${percentageKept}% - CONTENT BELOW IS INCOMPLETE (context nearly full)`;
    } else if (truncationLevel === 'aggressive') {
      warning = `⚠️ WARNING: Output truncated to ${percentageKept}% - CONTENT BELOW IS INCOMPLETE (high context usage)`;
    } else if (truncationLevel === 'moderate') {
      warning = `⚠️ Output truncated to ${percentageKept}% - CONTENT BELOW IS INCOMPLETE (context limit)`;
    } else {
      warning = `⚠️ Output truncated to ${percentageKept}% - CONTENT BELOW IS INCOMPLETE`;
    }

    return `${warning}\n${toolGuidance ? `Next step: ${toolGuidance}` : ''}`;
  }

  /**
   * Get tool-specific guidance for handling truncated output
   *
   * @param toolName Name of the tool
   * @returns Tool-specific guidance string
   */
  private getToolSpecificGuidance(toolName: string): string {
    // If we have ToolManager, query the tool directly
    if (this.toolManager) {
      const tool = this.toolManager.getTool(toolName);
      if (tool && typeof tool.getTruncationGuidance === 'function') {
        return tool.getTruncationGuidance();
      }
    }

    // Fallback to default guidance
    return 'Consider narrowing the scope of your query or using filters';
  }

  /**
   * Estimate how many tool calls can still be made
   *
   * @returns Estimated number of remaining tool calls
   */
  estimateRemainingToolCalls(): number {
    // Calculate remaining context budget
    const remainingTokens = this.getRemainingContextBudget();

    // Get average tool result size
    const avgToolSize = this.getAverageToolSize();

    // Estimate remaining calls
    if (remainingTokens <= 0 || avgToolSize <= 0) {
      return 0;
    }

    const estimatedCalls = Math.max(
      0,
      Math.floor(remainingTokens / avgToolSize)
    );
    return Math.min(estimatedCalls, BUFFER_SIZES.MAX_ESTIMATED_TOOL_CALLS);
  }

  /**
   * Get truncation level based on context percentage
   *
   * @param contextPct Current context usage percentage
   * @returns Truncation level name
   */
  private getTruncationLevel(contextPct: number): TruncationLevel {
    for (const [level, range] of Object.entries(
      ToolResultManager.TRUNCATION_LEVELS
    )) {
      if (contextPct >= range.min && contextPct < range.max) {
        return level as TruncationLevel;
      }
    }
    return 'critical'; // Default for 95%+
  }

  /**
   * Calculate remaining context budget in tokens
   *
   * @returns Remaining tokens available for tool results
   */
  private getRemainingContextBudget(): number {
    const totalContext = this.tokenManager.getContextSize();
    const usedTokens = this.tokenManager.getCurrentTokenCount();
    const bufferTokens = Math.floor(totalContext * TOKEN_MANAGEMENT.SAFETY_BUFFER_PERCENT); // 10% buffer for safety
    // The calibrated message count already includes the system message and
    // provider calibration. Charge only schemas and dynamic request context
    // here; subtracting fixedOverhead would charge those included costs twice.
    const overhead = this.getRequestOnlyOverhead();

    return Math.max(0, totalContext - usedTokens - bufferTokens - overhead);
  }

  /** Costs outside the calibrated message count, published by the owning agent. */
  private getRequestOnlyOverhead(): number {
    try {
      const registry = ServiceRegistry.getInstance();
      const agentId = registry.get('agent')?.getInstanceId?.();
      if (!agentId) return 0;
      return registry.get('context_budget')?.get(agentId)?.requestOnlyOverhead ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Get average tool result size for estimation
   *
   * @returns Average tool result size in tokens
   */
  private getAverageToolSize(): number {
    // If we have actual usage statistics, use those (most accurate)
    if (this.toolUsageStats.size > 0) {
      let totalTokens = 0;
      let totalCalls = 0;

      for (const stats of this.toolUsageStats.values()) {
        totalTokens += stats.totalTokens;
        totalCalls += stats.callCount;
      }

      if (totalCalls > 0) {
        return Math.floor(totalTokens / totalCalls);
      }
    }

    // If no stats but we have ToolManager, average tool estimates
    if (this.toolManager) {
      const tools = this.toolManager.getAllTools();
      if (tools.length > 0) {
        const totalEstimate = tools.reduce((sum, tool) => {
          const estimate = typeof tool.getEstimatedOutputSize === 'function'
            ? tool.getEstimatedOutputSize()
            : TOOL_OUTPUT_ESTIMATES.DEFAULT;
          return sum + estimate;
        }, 0);
        return Math.floor(totalEstimate / tools.length);
      }
    }

    // Final fallback to default
    return TOOL_OUTPUT_ESTIMATES.DEFAULT;
  }

  /**
   * Update tool usage statistics
   *
   * @param toolName Name of the tool
   * @param resultTokens Number of tokens in the result
   */
  private updateToolStats(toolName: string, resultTokens: number): void {
    if (!this.toolUsageStats.has(toolName)) {
      this.toolUsageStats.set(toolName, {
        callCount: 0,
        totalTokens: 0,
      });
    }

    const stats = this.toolUsageStats.get(toolName)!;
    stats.callCount++;
    stats.totalTokens += resultTokens;

    // Keep statistics reasonable (prevent overflow in long sessions)
    if (stats.callCount > BUFFER_SIZES.STATS_RESET_THRESHOLD) {
      // Reset with current averages to maintain recent behavior
      const avgSize = Math.floor(stats.totalTokens / stats.callCount);
      const resetValue = BUFFER_SIZES.STATS_RESET_THRESHOLD / 10; // Reset to 1/10th of threshold for averaging
      stats.callCount = resetValue;
      stats.totalTokens = avgSize * resetValue;
    }
  }

  /**
   * Get current statistics
   *
   * @returns Statistics about tool usage and context
   */
  getStats(): {
    toolCount: number;
    totalCalls: number;
    averageSize: number;
    remainingCalls: number;
    truncationLevel: TruncationLevel;
  } {
    const contextPct = this.tokenManager.getContextUsagePercentage();
    let totalCalls = 0;
    for (const stats of this.toolUsageStats.values()) {
      totalCalls += stats.callCount;
    }

    return {
      toolCount: this.toolUsageStats.size,
      totalCalls,
      averageSize: this.getAverageToolSize(),
      remainingCalls: this.estimateRemainingToolCalls(),
      truncationLevel: this.getTruncationLevel(contextPct),
    };
  }
}
