/**
 * LoopDetector - Unified loop and cycle detection system
 *
 * Detects when an agent is stuck in repetitive patterns:
 * 1. Text-based loops: Repeated patterns in streaming output (thinking/response)
 * 2. Tool call cycles: Repetitive tool invocations without progress
 */

import { logger } from '../services/Logger.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { ActivityEventType } from '../types/index.js';
import type { LoopPattern, LoopInfo } from './types/loopDetection.js';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { resolvePath } from '../utils/pathUtils.js';
import { editTargets } from '../utils/editTargets.js';
import { AGENT_CONFIG } from '../config/constants.js';

// ============================================================================
// TEXT LOOP DETECTION
// ============================================================================

/**
 * Configuration for text-based loop detection
 */
export interface TextLoopConfig {
  /** Event type to monitor (e.g., THOUGHT_CHUNK, RESPONSE_CHUNK) */
  eventType: ActivityEventType;
  /** Event types that mark the end of the current text stream and clear accumulated text */
  resetEventTypes?: readonly ActivityEventType[];
  /** Pattern matchers to apply */
  patterns: LoopPattern[];
  /** Grace period before starting checks (milliseconds) */
  warmupPeriodMs: number;
  /** How often to check for loops (milliseconds) */
  checkIntervalMs: number;
  /** Callback when loop detected */
  onLoopDetected: (info: LoopInfo) => void;
}

/**
 * TextLoopDetector monitors streaming text for repetitive patterns
 *
 * Detects loops in thinking or response streams by accumulating chunks
 * and periodically running pattern matchers against the accumulated text.
 */
class TextLoopDetector {
  private config: TextLoopConfig;
  private activityStream: ActivityStream;
  private instanceId: string;
  private accumulatedText: string = '';
  private warmupTimer: NodeJS.Timeout | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private isMonitoring: boolean = false;
  private hasDetectedLoop: boolean = false;
  private unsubscribeText: (() => void) | null = null;
  private unsubscribeResets: Array<() => void> = [];

  constructor(config: TextLoopConfig, activityStream: ActivityStream, instanceId: string) {
    this.config = config;
    this.activityStream = activityStream;
    this.instanceId = instanceId;
    this.subscribeToEvents();
  }

  private subscribeToEvents(): void {
    this.unsubscribeFromEvents();

    this.unsubscribeText = this.activityStream.subscribe(
      this.config.eventType,
      (event) => {
        const chunk = event.data?.chunk;
        if (typeof chunk === 'string' && chunk.length > 0) {
          this.accumulatedText += chunk;
          if (!this.isMonitoring && chunk.trim().length > 0) {
            this.start();
          }
        }
      }
    );

    const resetEventTypes = Array.from(new Set(this.config.resetEventTypes ?? []))
      .filter((eventType) => eventType !== this.config.eventType);

    this.unsubscribeResets = resetEventTypes.map((eventType) =>
      this.activityStream.subscribe(eventType, () => {
        this.clearCurrentStream(`reset event: ${eventType}`);
      })
    );
  }

  private unsubscribeFromEvents(): void {
    if (this.unsubscribeText) {
      this.unsubscribeText();
      this.unsubscribeText = null;
    }

    for (const unsubscribe of this.unsubscribeResets) {
      unsubscribe();
    }
    this.unsubscribeResets = [];
  }

  private clearTimers(): void {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }

    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }

    this.isMonitoring = false;
  }

  private clearCurrentStream(reason: string): void {
    const hadState = this.accumulatedText.length > 0 || this.isMonitoring || this.hasDetectedLoop;

    this.clearTimers();
    this.accumulatedText = '';
    this.hasDetectedLoop = false;

    if (hadState) {
      logger.debug('[TEXT_LOOP_DETECTOR]', this.instanceId, `Cleared current stream (${reason})`);
    }
  }

  private start(): void {
    if (this.isMonitoring) return;

    this.isMonitoring = true;
    this.hasDetectedLoop = false;

    logger.debug(
      '[TEXT_LOOP_DETECTOR]',
      this.instanceId,
      `Started - event: ${this.config.eventType}, warmup: ${this.config.warmupPeriodMs}ms, check interval: ${this.config.checkIntervalMs}ms, patterns: ${this.config.patterns.length}`
    );

    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      this.checkTimer = setInterval(() => {
        this.checkForLoops();
      }, this.config.checkIntervalMs);
      this.checkForLoops();
      logger.debug('[TEXT_LOOP_DETECTOR]', this.instanceId, 'Warmup complete, checks started');
    }, this.config.warmupPeriodMs);
  }

  private checkForLoops(): void {
    if (this.hasDetectedLoop || this.accumulatedText.length === 0) return;

    logger.debug(
      '[TEXT_LOOP_DETECTOR]',
      this.instanceId,
      `Checking ${this.accumulatedText.length} chars for patterns (${this.config.patterns.length} patterns)`
    );

    // First match wins
    for (const pattern of this.config.patterns) {
      try {
        const loopInfo = pattern.check(this.accumulatedText);
        if (loopInfo) {
          this.handleLoopDetected(loopInfo);
          return;
        }
      } catch (error) {
        logger.error('[TEXT_LOOP_DETECTOR]', this.instanceId, `Pattern ${pattern.name} check failed:`, error);
      }
    }
  }

  private handleLoopDetected(info: LoopInfo): void {
    this.hasDetectedLoop = true;

    logger.debug(
      '[TEXT_LOOP_DETECTOR]',
      this.instanceId,
      `Loop detected: ${info.reason} (pattern: ${info.patternName})`
    );

    try {
      this.config.onLoopDetected(info);
    } catch (error) {
      logger.error('[TEXT_LOOP_DETECTOR]', this.instanceId, 'Loop detection callback failed:', error);
    }

    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
  }

  stop(): void {
    const wasMonitoring = this.isMonitoring;
    this.clearTimers();
    this.unsubscribeFromEvents();

    if (!wasMonitoring) return;
    logger.debug('[TEXT_LOOP_DETECTOR]', this.instanceId, 'Stopped');
  }

  reset(): void {
    this.clearCurrentStream('reset');
    this.unsubscribeFromEvents();
    this.subscribeToEvents();
    logger.debug('[TEXT_LOOP_DETECTOR]', this.instanceId, 'Reset');
  }

  getAccumulatedLength(): number {
    return this.accumulatedText.length;
  }

  isActive(): boolean {
    return this.isMonitoring;
  }

  hasDetected(): boolean {
    return this.hasDetectedLoop;
  }
}

// ============================================================================
// TOOL CALL CYCLE DETECTION
// ============================================================================

/**
 * Tool call entry for cycle detection history
 */
interface ToolCallHistoryEntry {
  signature: string;
  searchCommand?: string;
  targetSignature?: string;
  toolName: string;
  timestamp: number;
  success?: boolean;
  fileHashes?: Map<string, string>;
}

/**
 * Issue types for cycle detection
 */
export type IssueType =
  | 'exact_duplicate'
  | 'repeated_failure'
  | 'similar_calls'
  | 'low_hit_rate'
  | 'empty_streak';

/**
 * Severity levels for detected issues
 */
export type Severity = 'high' | 'medium' | 'low';

/**
 * Cycle detection result for a specific tool call
 */
export interface CycleInfo {
  toolName: string;
  count: number;
  isValidRepeat: boolean;
  issueType?: IssueType;
  severity?: Severity;
  customMessage?: string;
  metadata?: {
    filePath?: string;
    hitRate?: number;
    consecutiveEmpty?: number;
    searchTotal?: number;
    searchHits?: number;
    priorFailureCount?: number;
    failureCount?: number;
    failureThreshold?: number;
    [key: string]: any;
  };
}

/** Only completed searches contribute evidence about search quality. */
export function searchOutcome(name: string, result?: { success: boolean; [key: string]: any }): 'hit' | 'empty' | undefined {
  if (!result?.success || !['grep', 'glob'].includes(name.toLowerCase())) return undefined;
  const found = result.matches?.length > 0 || result.files?.length > 0 ||
    result.count > 0 || result.total_matches > 0 || result.total_files > 0 ||
    (typeof result.output === 'string' && result.output.trim().length > 0);
  return found ? 'hit' : 'empty';
}

function searchCommandOf(call: { name: string; arguments: Record<string, unknown> }): string | undefined {
  const command = call.arguments?.command;
  return call.name === 'bash' && typeof command === 'string' && /^\s*(?:grep|rg)\s/.test(command)
    ? command : undefined;
}

/**
 * ToolCycleDetector tracks repetitive tool call patterns
 *
 * Detects when the same or similar tools are called repeatedly without progress,
 * indicating the agent is stuck in a cycle.
 */
class ToolCycleDetector {
  private instanceId: string;
  private toolCallHistory: ToolCallHistoryEntry[] = [];
  private searchHits: number = 0;
  private searchTotal: number = 0;
  private consecutiveEmpty: number = 0;
  private readonly maxHistory: number;
  private readonly cycleThreshold: number;
  // Cache file hashes with mtime to avoid recomputing unchanged files
  private fileHashCache: Map<string, { hash: string; mtime: number }> = new Map();

  constructor(instanceId: string, maxHistory?: number, cycleThreshold?: number) {
    this.instanceId = instanceId;
    this.maxHistory = maxHistory ?? AGENT_CONFIG.MAX_TOOL_HISTORY;
    this.cycleThreshold = cycleThreshold ?? AGENT_CONFIG.CYCLE_THRESHOLD;
  }

  private createToolCallSignature(toolCall: {
    function: { name: string; arguments: Record<string, any> };
  }): string {
    const { name, arguments: args } = toolCall.function;
    const fields: string[] = [name];

    const sortedKeys = Object.keys(args || {}).sort();
    for (const key of sortedKeys) {
      if (key === 'description' && name.toLowerCase() === 'bash') continue;
      fields.push(`${JSON.stringify(key)}:${this.stableArgumentValue(args[key])}`);
    }

    // Argument strings can themselves contain pipes, e.g. shell pipelines and regexes.
    return JSON.stringify(fields);
  }

  /**
   * Canonical JSON for model-supplied arguments.
   *
   * Array string coercion collapses every object to `[object Object]`, making
   * semantically different calls (notably todo state updates and structured
   * query filters) look exactly identical. Plain JSON.stringify also makes
   * object insertion order part of identity. Normalize recursively so exact
   * cycle detection reflects values and structure, independent of key order.
   */
  private stableArgumentValue(value: unknown): string {
    const normalize = (current: unknown): unknown => {
      if (Array.isArray(current)) return current.map(normalize);
      if (current && typeof current === 'object') {
        return Object.fromEntries(
          Object.entries(current as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, nested]) => [key, normalize(nested)])
        );
      }
      return current;
    };

    const serialized = JSON.stringify(normalize(value));
    return serialized === undefined ? String(value) : serialized;
  }

  /**
   * Identify the resource an operation acts on without coupling cycle detection
   * to individual tools or including mutable payloads such as patch contents.
   */
  private createTargetSignature(toolCall: {
    function: { name: string; arguments: Record<string, any> };
  }): string | undefined {
    const { name, arguments: args } = toolCall.function;
    // Switching between creation and patching does not change the edit target.
    const edited = editTargets(name, args);
    if (edited.length) return 'file-edit|' + edited.map(target => resolvePath(target)).sort().join('|');
    const targetEntries = Object.entries(toolCall.function.arguments || {})
      .filter(([key, value]) =>
        /(^|_)(file|path|dir|directory|url|uri|id|name)s?$/i.test(key)
        && value !== undefined
      )
      .sort(([left], [right]) => left.localeCompare(right));

    if (targetEntries.length === 0) return undefined;
    return `${toolCall.function.name}|${JSON.stringify(Object.fromEntries(targetEntries))}`;
  }

  private detectRepeatedTargetFailure(toolCall: {
    function: { name: string; arguments: Record<string, any> };
  }, phase: 'prospective' | 'recorded' = 'prospective'): CycleInfo | null {
    const targetSignature = this.createTargetSignature(toolCall);
    if (!targetSignature) return null;

    const priorFailureCount = this.toolCallHistory.filter(entry =>
      entry.targetSignature === targetSignature && entry.success === false
    ).length;
    const threshold = phase === 'prospective'
      ? this.cycleThreshold - 1
      : this.cycleThreshold;
    if (priorFailureCount < threshold) return null;

    const count = phase === 'prospective'
      ? priorFailureCount + 1
      : priorFailureCount;

    return {
      toolName: toolCall.function.name,
      count,
      isValidRepeat: false,
      issueType: 'repeated_failure',
      severity: 'high',
      customMessage: `${toolCall.function.name} has repeatedly failed on the same target. Inspect the failure and change approach.`,
      metadata: {
        ...(phase === 'prospective'
          ? { priorFailureCount }
          : { failureCount: priorFailureCount }),
        failureThreshold: this.cycleThreshold,
      },
    };
  }

  private detectExactDuplicate(
    toolCall: {
      function: { name: string; arguments: Record<string, any> };
    },
    phase: 'prospective' | 'recorded'
  ): CycleInfo | null {
    const signature = this.createToolCallSignature(toolCall);
    const matchingCalls = this.toolCallHistory.filter(entry => entry.signature === signature);
    const count = matchingCalls.length + (phase === 'prospective' ? 1 : 0);
    if (count < this.cycleThreshold) return null;

    const isValidRepeat = this.isValidFileRepeat(toolCall, matchingCalls);
    const failureCount = matchingCalls.filter(entry => entry.success === false).length;
    return {
      toolName: toolCall.function.name,
      count,
      isValidRepeat,
      issueType: 'exact_duplicate',
      severity: isValidRepeat ? 'low' : 'high',
      metadata: {
        ...(phase === 'prospective'
          ? { priorFailureCount: failureCount }
          : { failureCount }),
        failureThreshold: this.cycleThreshold,
      },
    };
  }

  private getReadFilePaths(args: Record<string, any>): string[] {
    const value = args.file_path ?? args.file_paths;
    if (Array.isArray(value)) return value.filter((path): path is string => typeof path === 'string');
    return typeof value === 'string' ? [value] : [];
  }

  private getFileHash(filePath: string): string | null {
    try {
      // Get file stats to check mtime
      const stats = fs.statSync(filePath);
      const mtime = stats.mtimeMs;

      // Check cache for existing entry with matching mtime
      const cached = this.fileHashCache.get(filePath);
      if (cached && cached.mtime === mtime) {
        return cached.hash;
      }

      // Cache miss or file changed - compute new hash
      const content = fs.readFileSync(filePath, 'utf8');
      const hash = crypto.createHash('md5').update(content).digest('hex');

      // Update cache
      this.fileHashCache.set(filePath, { hash, mtime });

      return hash;
    } catch (error) {
      return null;
    }
  }

  private isValidFileRepeat(
    toolCall: { function: { name: string; arguments: Record<string, any> } },
    previousCalls: ToolCallHistoryEntry[]
  ): boolean {
    if (toolCall.function.name !== 'Read' && toolCall.function.name !== 'read') {
      return false;
    }

    const filePath = this.getReadFilePaths(toolCall.function.arguments)[0];
    if (!filePath) return false;

    const currentHash = this.getFileHash(filePath);
    if (!currentHash) return false;

    for (const prevCall of previousCalls) {
      if (prevCall.fileHashes && prevCall.fileHashes.has(filePath)) {
        const prevHash = prevCall.fileHashes.get(filePath);
        if (prevHash !== currentHash) {
          return true; // File was modified
        }
      }
    }

    return false;
  }

  private parseSignature(signature: string): { toolName: string; params: Set<string> } {
    const parts: string[] = JSON.parse(signature);
    const toolName = parts[0] || '';
    const params = new Set(parts.slice(1));
    return { toolName, params };
  }

  private areSimilarSignatures(sig1: string, sig2: string): boolean {
    if (sig1 === sig2) return false;

    const parsed1 = this.parseSignature(sig1);
    const parsed2 = this.parseSignature(sig2);

    if (parsed1.toolName !== parsed2.toolName) return false;

    const intersection = new Set([...parsed1.params].filter(p => parsed2.params.has(p)));
    const union = new Set([...parsed1.params, ...parsed2.params]);

    const similarity = union.size > 0 ? intersection.size / union.size : 0;
    return similarity >= 0.6;
  }

  /** Advisory only. A search that grows by one insertion per call can
   * consume an entire turn enumerating exclusions. Different paths with
   * the same output pipeline are independent queries. */
  private growingSearchCount(command: string): number {
    let count = 1;
    for (let i = this.toolCallHistory.length - 1; i >= 0; i--) {
      const earlier = this.toolCallHistory[i]?.searchCommand;
      if (!earlier) break;
      if (earlier.length >= command.length) continue;
      let offset = 0;
      while (offset < earlier.length && earlier[offset] === command[offset]) offset++;
      if (command[offset] !== '|' || !command.endsWith(earlier.slice(offset))) continue;
      command = earlier;
      count++;
    }
    return count;
  }

  private detectSimilarCalls(toolCall: {
    function: { name: string; arguments: Record<string, any> };
  }): CycleInfo | null {
    const search = searchCommandOf(toolCall.function);
    const growing = search ? this.growingSearchCount(search) : 0;
    const signature = this.createToolCallSignature(toolCall);
    const similar = this.toolCallHistory.filter(entry => this.areSimilarSignatures(entry.signature, signature));
    const count = Math.max(growing - 1, similar.length);

    if (count >= AGENT_CONFIG.SIMILAR_CALL_THRESHOLD) {
      return {
        toolName: toolCall.function.name,
        count: count + 1,
        isValidRepeat: false,
        issueType: 'similar_calls',
        severity: 'medium',
        customMessage: growing > AGENT_CONFIG.SIMILAR_CALL_THRESHOLD
          ? `You have extended the same search filter ${growing - 1} times. Stop enumerating terms. Inspect a representative definition or the code that consumes it, then proceed using the evidence you have.`
          : `Similar ${toolCall.function.name} calls detected ${count + 1} times. Consider if you're making progress or stuck in a pattern.`,
        metadata: {
          similarCallCount: count + 1,
        },
      };
    }

    return null;
  }

  private detectLowHitRate(): CycleInfo | null {
    if (!this.consecutiveEmpty || this.searchTotal < AGENT_CONFIG.MIN_SEARCHES_FOR_HIT_RATE) {
      return null;
    }

    const hitRate = this.searchHits / this.searchTotal;

    if (hitRate < AGENT_CONFIG.HIT_RATE_THRESHOLD) {
      return {
        toolName: 'Search',
        count: this.searchTotal,
        isValidRepeat: false,
        issueType: 'low_hit_rate',
        severity: 'high',
        customMessage: `Low search success rate: ${Math.round(hitRate * 100)}% (${this.searchHits}/${this.searchTotal}). Consider adjusting search strategy or looking in different locations.`,
        metadata: {
          hitRate,
          searchHits: this.searchHits,
          searchTotal: this.searchTotal,
        },
      };
    }

    return null;
  }

  private detectEmptyStreak(): CycleInfo | null {
    if (this.consecutiveEmpty >= AGENT_CONFIG.EMPTY_STREAK_THRESHOLD) {
      return {
        toolName: 'Search',
        count: this.consecutiveEmpty,
        isValidRepeat: false,
        issueType: 'empty_streak',
        severity: 'high',
        customMessage: `${this.consecutiveEmpty} consecutive searches with no results. Consider changing your search approach or exploring different paths.`,
        metadata: {
          consecutiveEmpty: this.consecutiveEmpty,
        },
      };
    }

    return null;
  }

  detectCycles(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>
  ): Map<string, CycleInfo> {
    const cycles = new Map<string, CycleInfo>();

    // Per-tool-call detections
    for (const toolCall of toolCalls) {
      // 1. Exact duplicate detection
      const exactDuplicate = this.detectExactDuplicate(toolCall, 'prospective');

      if (exactDuplicate) {
        cycles.set(toolCall.id, exactDuplicate);

        logger.debug(
          '[TOOL_CYCLE_DETECTOR]',
          this.instanceId,
          `Detected exact duplicate: ${toolCall.function.name} called ${exactDuplicate.count} times (valid repeat: ${exactDuplicate.isValidRepeat})`
        );
      }

      // Exact arguments often drift slightly while a model remains stuck on
      // the same failed operation. Detect that at the resource boundary.
      if (!cycles.has(toolCall.id)) {
        const repeatedFailure = this.detectRepeatedTargetFailure(toolCall);
        if (repeatedFailure) {
          cycles.set(toolCall.id, repeatedFailure);
          logger.debug(
            '[TOOL_CYCLE_DETECTOR]',
            this.instanceId,
            `Detected repeated target failure: ${toolCall.function.name} (${repeatedFailure.count} attempts)`
          );
        }
      }

      // Different ranges in one file and related search queries are normal
      // exploration. Exact duplicates, failures and empty results are tracked separately.
      if (!cycles.has(toolCall.id) && !['read', 'grep', 'glob'].includes(toolCall.function.name.toLowerCase())) {
        const similarCalls = this.detectSimilarCalls(toolCall);
        if (similarCalls) {
          cycles.set(toolCall.id, similarCalls);
          logger.debug('[TOOL_CYCLE_DETECTOR]', this.instanceId, `Detected similar calls: ${toolCall.function.name}`);
        }
      }
    }

    // Global detections
    const globalId = 'global-pattern-detection';

    const lowHitRate = this.detectLowHitRate();
    if (lowHitRate) {
      cycles.set(globalId, lowHitRate);
      logger.debug('[TOOL_CYCLE_DETECTOR]', this.instanceId, `Detected low hit rate: ${lowHitRate.metadata?.hitRate}`);
    }

    if (!cycles.has(globalId)) {
      const emptyStreak = this.detectEmptyStreak();
      if (emptyStreak) {
        cycles.set(globalId, emptyStreak);
        logger.debug('[TOOL_CYCLE_DETECTOR]', this.instanceId, `Detected empty streak: ${emptyStreak.metadata?.consecutiveEmpty}`);
      }
    }

    return cycles;
  }

  /**
   * Classify failed calls after their outcomes have been recorded.
   *
   * Unlike prospective cycle detection, this method never adds a hypothetical
   * next call. It reports only failures that actually occurred, including
   * repeated calls issued together in one model response.
   */
  detectRecordedFailures(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>
  ): Map<string, CycleInfo> {
    const cycles = new Map<string, CycleInfo>();

    for (const toolCall of toolCalls) {
      const exactDuplicate = this.detectExactDuplicate(toolCall, 'recorded');
      if (exactDuplicate && (exactDuplicate.metadata?.failureCount ?? 0) >= this.cycleThreshold) {
        cycles.set(toolCall.id, exactDuplicate);
        continue;
      }

      const repeatedFailure = this.detectRepeatedTargetFailure(toolCall, 'recorded');
      if (repeatedFailure) cycles.set(toolCall.id, repeatedFailure);
    }

    return cycles;
  }

  private recordMetrics(
    toolCall: { function: { name: string; arguments: Record<string, any> } },
    result?: { success: boolean; [key: string]: any }
  ): void {
    const outcome = searchOutcome(toolCall.function.name, result);
    if (!outcome) return;
    this.searchTotal++;
    if (outcome === 'hit') {
      this.searchHits++;
      this.consecutiveEmpty = 0;
    } else {
      this.consecutiveEmpty++;
    }
  }

  recordToolCalls(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>,
    results?: Array<{ success: boolean; [key: string]: any }>
  ): void {
    for (let i = 0; i < toolCalls.length; i++) {
      const toolCall = toolCalls[i];
      if (!toolCall) continue;

      const signature = this.createToolCallSignature(toolCall);
      const targetSignature = this.createTargetSignature(toolCall);
      let fileHashes: Map<string, string> | undefined;

      // A successful retry is concrete evidence that an earlier failure on
      // the same operation or resource is no longer relevant. Do not infer
      // progress merely from unrelated intervening calls: alternating a
      // failing check with different edits is itself a common failure loop.
      if (results?.[i]?.success === true) {
        this.toolCallHistory = this.toolCallHistory.filter(entry =>
          entry.success !== false
          || (entry.signature !== signature
            && (!targetSignature || entry.targetSignature !== targetSignature))
        );
      }

      // Record metrics
      if (results && results[i]) {
        this.recordMetrics(toolCall, results[i]);
      } else {
        this.recordMetrics(toolCall);
      }

      // Capture file hashes for read operations
      if (toolCall.function.name === 'Read' || toolCall.function.name === 'read') {
        fileHashes = new Map();
        const filePaths = this.getReadFilePaths(toolCall.function.arguments);
        for (const filePath of filePaths) {
          const hash = this.getFileHash(filePath);
          if (hash) {
            fileHashes.set(filePath, hash);
          }
        }
      }

      this.toolCallHistory.push({
        signature,
        searchCommand: searchCommandOf(toolCall.function),
        targetSignature,
        toolName: toolCall.function.name,
        timestamp: Date.now(),
        success: results?.[i]?.success,
        fileHashes,
      });
    }

    // Trim history to max size
    while (this.toolCallHistory.length > this.maxHistory) {
      this.toolCallHistory.shift();
    }
  }

  clearHistory(): void {
    this.toolCallHistory = [];
    this.searchHits = 0;
    this.searchTotal = 0;
    this.consecutiveEmpty = 0;
    logger.debug('[TOOL_CYCLE_DETECTOR]', this.instanceId, 'History cleared');
  }

  getHistorySize(): number {
    return this.toolCallHistory.length;
  }
}

// ============================================================================
// UNIFIED LOOP DETECTOR
// ============================================================================

/**
 * Configuration for the unified loop detector
 */
export interface LoopDetectorConfig {
  /** Agent instance ID for logging */
  instanceId?: string;
  /** Configuration for thinking loop detection (optional) */
  thinkingLoopConfig?: TextLoopConfig;
  /** Configuration for response loop detection (optional) */
  responseLoopConfig?: TextLoopConfig;
  /** Maximum tool call history to track (optional) */
  maxToolHistory?: number;
  /** Number of identical calls to trigger cycle detection (optional) */
  cycleThreshold?: number;
}

/**
 * LoopDetector - Unified loop and cycle detection
 *
 * Single entry point for all loop detection:
 * - Text-based loops in thinking/response streams
 * - Tool call cycles and repetitive patterns
 */
export class LoopDetector {
  private readonly instanceId: string;
  private thinkingDetector: TextLoopDetector | null = null;
  private responseDetector: TextLoopDetector | null = null;
  private toolCycleDetector: ToolCycleDetector;

  constructor(config: LoopDetectorConfig, activityStream?: ActivityStream) {
    this.instanceId = config.instanceId ?? 'unknown';

    // Initialize text loop detectors if configured
    if (config.thinkingLoopConfig && activityStream) {
      this.thinkingDetector = new TextLoopDetector(
        config.thinkingLoopConfig,
        activityStream,
        this.instanceId
      );
    }

    if (config.responseLoopConfig && activityStream) {
      this.responseDetector = new TextLoopDetector(
        config.responseLoopConfig,
        activityStream,
        this.instanceId
      );
    }

    // Always initialize tool cycle detector
    this.toolCycleDetector = new ToolCycleDetector(
      this.instanceId,
      config.maxToolHistory,
      config.cycleThreshold
    );

    logger.debug('[LOOP_DETECTOR]', this.instanceId, 'Created');
  }

  // Text loop detection methods
  stopTextDetectors(): void {
    this.thinkingDetector?.stop();
    this.responseDetector?.stop();
  }

  resetTextDetectors(): void {
    this.thinkingDetector?.reset();
    this.responseDetector?.reset();
  }

  getThinkingAccumulatedLength(): number {
    return this.thinkingDetector?.getAccumulatedLength() ?? 0;
  }

  getResponseAccumulatedLength(): number {
    return this.responseDetector?.getAccumulatedLength() ?? 0;
  }

  isThinkingDetectorActive(): boolean {
    return this.thinkingDetector?.isActive() ?? false;
  }

  hasThinkingLoopDetected(): boolean {
    return this.thinkingDetector?.hasDetected() ?? false;
  }

  // Tool cycle detection methods
  detectCycles(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>
  ): Map<string, CycleInfo> {
    return this.toolCycleDetector.detectCycles(toolCalls);
  }

  detectRecordedFailures(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>
  ): Map<string, CycleInfo> {
    return this.toolCycleDetector.detectRecordedFailures(toolCalls);
  }

  recordToolCalls(
    toolCalls: Array<{
      id: string;
      function: { name: string; arguments: Record<string, any> };
    }>,
    results?: Array<{ success: boolean; [key: string]: any }>
  ): void {
    this.toolCycleDetector.recordToolCalls(toolCalls, results);
  }

  clearToolHistory(): void {
    this.toolCycleDetector.clearHistory();
  }

  getToolHistorySize(): number {
    return this.toolCycleDetector.getHistorySize();
  }

  // Unified lifecycle methods
  reset(): void {
    this.resetTextDetectors();
    this.clearToolHistory();
    logger.debug('[LOOP_DETECTOR]', this.instanceId, 'Full reset');
  }
}
