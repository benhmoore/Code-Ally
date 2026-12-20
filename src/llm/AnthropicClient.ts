import Anthropic from '@anthropic-ai/sdk';
import {
  ModelClient,
  type LLMResponse,
  type ModelClientCapabilities,
  type ModelClientConfig,
  type ModelRequestPreview,
  type SendOptions,
} from './ModelClient.js';
import type { Message } from '../types/index.js';
import { ActivityEventType } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { ProviderCheckpointState } from '../agent/compaction/types.js';
import { runWithRetries } from './httpTransport.js';
import { ID_GENERATION, RETRY_CONFIG } from '../config/constants.js';
import { imageInputUnavailable, isImageInputRejection } from './messageImages.js';
import { emitModelRetryActivity } from './retryActivity.js';
import { logger } from '../services/Logger.js';
import {
  endsWithUnansweredToolUse,
  extractResponse,
  isToolPairingRejection,
  persistableContent,
  prepareConversation,
  requestMessages,
  toolDefinitions,
  withCacheBreakpoints,
  withEphemeralTail,
  type PreparedConversation,
  type WireMessage,
} from './anthropicMessages.js';
import {
  computeUsageCost,
  isConversationIteration,
  usageIterations,
} from './anthropicPricing.js';

import type * as Wire from '@anthropic-ai/sdk/resources/beta/messages/messages';
type ProviderState = Extract<ProviderCheckpointState, { kind: 'anthropic-messages' }>;
type Effort = NonNullable<Wire.BetaOutputConfig['effort']>;

const BETA_THINKING_BINDING = 'thinking-binding-controls-2026-08-01';
const BETA_SERVER_FALLBACK = 'server-side-fallback-2026-07-01';
const BETA_THRESHOLD_COMPACTION = 'compact-2026-01-12';
const BETA_ON_DEMAND_COMPACTION = 'compact-2026-09-04';

/** Lowest trigger the compaction edit accepts. */
const MIN_COMPACTION_TRIGGER = 50_000;

/** Ordered weakest to strongest; clamping walks this list. */
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Live capabilities of the configured model, from the Models API. */
interface ModelProfile {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  adaptiveThinking: boolean;
  /** Undefined when discovery failed: the configured effort is then sent unclamped. */
  efforts?: readonly Effort[];
  thresholdCompaction: boolean;
  onDemandCompaction: boolean;
  fallbackModels: readonly string[];
}

/** Used when discovery fails: assume a current model, but never opt into optional betas. */
const PERMISSIVE_PROFILE: ModelProfile = {
  adaptiveThinking: true,
  thresholdCompaction: false,
  onDemandCompaction: false,
  fallbackModels: [],
};

function profileFrom(info: Anthropic.Beta.Models.BetaModelInfo): ModelProfile {
  const caps = info.capabilities;
  return {
    ...(info.max_input_tokens ? { maxInputTokens: info.max_input_tokens } : {}),
    ...(info.max_tokens ? { maxOutputTokens: info.max_tokens } : {}),
    ...(caps ? { supportsImages: caps.image_input.supported } : {}),
    adaptiveThinking: caps ? caps.thinking.types.adaptive.supported : true,
    ...(caps ? {
      efforts: caps.effort.supported ? EFFORTS.filter(level => caps.effort[level]?.supported) : [],
    } : {}),
    thresholdCompaction: caps?.context_management.compact_20260112?.supported === true,
    // The Models API does not publish `capabilities.compaction` for every model
    // that accepts on-demand compaction; absent, infer it from threshold
    // compaction, and a rejection by the API turns it off (compactProviderState).
    onDemandCompaction: caps?.compaction
      ? caps.compaction.supported === true && caps.compaction.summarize.supported
      : caps?.context_management.compact_20260112?.supported === true,
    fallbackModels: info.allowed_fallback_models ?? [],
  };
}

/** Nearest supported level at or below the request, else the weakest one offered. */
function clampEffort(requested: string | undefined, supported: readonly Effort[] | undefined): Effort | undefined {
  const index = EFFORTS.indexOf(requested as Effort);
  if (index < 0 || supported?.length === 0) return undefined;
  if (!supported) return EFFORTS[index];
  return [...supported].reverse().find(level => EFFORTS.indexOf(level) <= index) ?? supported[0];
}

function startsFromSignedCompaction(messages: readonly WireMessage[]): boolean {
  const content = messages[0]?.content;
  return Array.isArray(content)
    && content.some(block => block.type === 'compaction' && typeof (block as { signature?: unknown }).signature === 'string');
}

function baseUrl(endpoint: string): string {
  return endpoint.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function abortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Normalize SDK failures for the shared retry policy. A user abort surfaces as
 * an SDK error that retry logic would not recognize, and an error event inside
 * an already-open stream carries no HTTP status.
 */
function transportError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || error instanceof Anthropic.APIUserAbortError) return abortError();
  if (error instanceof Anthropic.APIError && error.status === undefined) {
    const status = error.type === 'overloaded_error' ? 529 : error.type === 'api_error' ? 500 : undefined;
    if (status) return Object.assign(new Error(error.message, { cause: error }), { status });
  }
  return error;
}

type RequestKind = 'send' | 'compact';

/** Native Anthropic Messages API transport replaying the provider's own append-only stream. */
export class AnthropicClient extends ModelClient {
  private _client?: Anthropic;
  private get client(): Anthropic {
    return this._client ??= this.createClient();
  }
  private _endpoint: string;
  private _modelName: string;
  private _maxTokens: number;
  private _reasoningEffort?: string;
  private readonly apiKey?: string;
  private readonly activityStream?: ActivityStream;
  private contextWindow: number;
  private _supportsImages?: boolean;
  private readonly profiles = new Map<string, ModelProfile>();
  /** Models whose API rejected `max_tokens: 0`; refreshing is not retried for them. */
  private readonly refreshRejected = new Set<string>();

  constructor(config: ModelClientConfig) {
    super();
    this._endpoint = config.endpoint;
    this._modelName = config.modelName ?? '';
    this._maxTokens = config.maxTokens;
    this._reasoningEffort = config.reasoningEffort;
    this.contextWindow = config.contextSize;
    this.apiKey = config.apiKey;
    this.activityStream = config.activityStream;
    this._supportsImages = config.supportsImages;
  }

  override get providerId(): string {
    return 'anthropic';
  }

  override get capabilities(): ModelClientCapabilities {
    return {
      nativeCompaction: true,
      exactInputTokens: true,
      opaqueReasoningReplay: true,
      stablePromptPrefix: true,
      uncachedUserTail: true,
      // Default `cache_control` TTL; every read restarts it.
      promptCacheTtlMs: 5 * 60 * 1000,
    };
  }

  get modelName(): string { return this._modelName; }
  get endpoint(): string { return this._endpoint; }

  setModelName(modelName: string): void { this._modelName = modelName; }
  override setSupportsImages(supportsImages: boolean | undefined): void {
    this._supportsImages = supportsImages;
  }
  setEndpoint(endpoint: string): void {
    this._endpoint = endpoint;
    this._client = undefined;
    this.profiles.clear();
  }
  setMaxTokens(maxTokens: number): void { this._maxTokens = maxTokens; }
  setContextSize(contextWindow: number): void { this.contextWindow = contextWindow; }
  setReasoningEffort(effort: string | undefined): void { this._reasoningEffort = effort; }

  async close(): Promise<void> {
    // The SDK owns no persistent resources that require explicit teardown.
  }

  private createClient(): Anthropic {
    return new Anthropic({
      // Absent, the SDK resolves ANTHROPIC_API_KEY or the `ant` profile itself.
      ...(this.apiKey ? { apiKey: this.apiKey } : {}),
      baseURL: baseUrl(this._endpoint),
      maxRetries: 0,
      timeout: RETRY_CONFIG.MAX_LLM_TIMEOUT,
    });
  }

  /** Capabilities are discovered once per model; failure degrades to permissive defaults. */
  private async profile(signal?: AbortSignal): Promise<ModelProfile> {
    const known = this.profiles.get(this._modelName);
    if (known) return known;
    let profile = PERMISSIVE_PROFILE;
    try {
      profile = profileFrom(await this.client.beta.models.retrieve(this._modelName, undefined, { signal }));
    } catch (error) {
      if (signal?.aborted) throw abortError();
      logger.warn(`[ANTHROPIC] Could not read capabilities for ${this._modelName}; using defaults:`, error);
    }
    this.profiles.set(this._modelName, profile);
    return profile;
  }

  /** Synchronous view for request previews, which must not touch the network. */
  private cachedProfile(): ModelProfile {
    return this.profiles.get(this._modelName) ?? PERMISSIVE_PROFILE;
  }

  private prepare(messages: readonly Message[], options: SendOptions, profile: ModelProfile, kind: RequestKind): PreparedConversation {
    return prepareConversation(messages, options.providerState, {
      supportsImages: this._supportsImages ?? profile.supportsImages,
      includeEphemeral: kind === 'send',
    });
  }

  private requestId(): string {
    const { RANDOM_STRING_RADIX, RANDOM_STRING_SUBSTRING_START, RANDOM_STRING_LENGTH_LONG } = ID_GENERATION;
    return `anthropic-${Date.now()}-${Math.random().toString(RANDOM_STRING_RADIX).substring(RANDOM_STRING_SUBSTRING_START, RANDOM_STRING_SUBSTRING_START + RANDOM_STRING_LENGTH_LONG)}`;
  }

  async send(messages: readonly Message[], options: SendOptions): Promise<LLMResponse> {
    const requestId = this.requestId();
    const profile = await this.profile(options.signal);
    let prepared = this.prepare(messages, options, profile, 'send');
    let payload = this.payload(prepared, options, profile, 'send');
    const supportsImages = this._supportsImages ?? profile.supportsImages;
    let requestContainsImages = supportsImages !== false
      && messages.some(message => (message.images?.length ?? 0) > 0);
    if (supportsImages === false) imageInputUnavailable(messages, this.modelName, options, this.activityStream);
    let usedImageFallback = false;
    let rebuiltStream = false;
    return runWithRetries<LLMResponse>({
      signal: options.signal,
      maxFailures: options.retryPolicy === 'foreground' ? RETRY_CONFIG.MAX_CONSECUTIVE_FAILURES : 3,
      maxTotalMs: RETRY_CONFIG.MAX_TOTAL_REQUEST_TIME,
      onInterrupted: () => ({ role: 'assistant', content: '', interrupted: true }),
      onError: (error) => { throw error; },
      onRetry: (label, delaySeconds, attempt) => {
        emitModelRetryActivity(options.activityStream ?? this.activityStream, {
          requestId,
          label,
          delaySeconds,
          attempt,
          parentId: options.parentId,
        });
      },
      attempt: async () => {
        const execute = async (): Promise<LLMResponse> => {
          const message = await this.stream(payload, options);
          return this.toResult(message, prepared, options);
        };

        for (;;) {
          try {
            return await execute();
          } catch (error) {
            if (!usedImageFallback && isImageInputRejection(error, requestContainsImages)) {
              imageInputUnavailable(messages, this.modelName, options, this.activityStream, true);
              this._supportsImages = false;
              usedImageFallback = true;
              prepared = this.prepare(messages, options, profile, 'send');
              payload = this.payload(prepared, options, profile, 'send');
              requestContainsImages = false;
              continue;
            }
            if (!rebuiltStream && error instanceof Anthropic.BadRequestError && isToolPairingRejection(error)) {
              // The persisted stream and Ally's window disagree about which tool
              // calls are answered. Ally's window is reconciled before every
              // request, so rebuild the stream from it once instead of failing.
              logger.warn(`[ANTHROPIC] ${this._modelName} rejected tool_use/tool_result pairing; rebuilding the request from the conversation:`, error.message);
              rebuiltStream = true;
              options = { ...options, providerState: undefined };
              prepared = this.prepare(messages, options, profile, 'send');
              payload = this.payload(prepared, options, profile, 'send');
              continue;
            }
            throw error;
          }
        }
      },
    });
  }

  override previewRequest(messages: readonly Message[], options: SendOptions): ModelRequestPreview {
    const profile = this.cachedProfile();
    const prepared = this.prepare(messages, options, profile, 'send');
    return {
      provider: 'anthropic',
      url: `${baseUrl(this._endpoint)}/v1/messages`,
      // The SDK adds `stream` itself; the wire body always carries it.
      payload: { ...this.payload(prepared, options, profile, 'send'), stream: true },
    };
  }

  override async countInput(messages: readonly Message[], options: SendOptions): Promise<number | null> {
    const profile = await this.profile(options.signal);
    const prepared = this.prepare(messages, options, profile, 'send');
    const frame = this.frame(options, profile);
    const counted = await this.runAuxiliary(() => this.client.beta.messages.countTokens({
      model: this._modelName,
      messages: requestMessages(prepared),
      ...(prepared.system ? { system: prepared.system } : {}),
      ...(frame.tools.length ? { tools: frame.tools } : {}),
      ...(frame.thinking ? { thinking: frame.thinking } : {}),
      ...(frame.betas.length ? { betas: frame.betas } : {}),
    }, { signal: options.signal }), options.signal);
    return counted.input_tokens;
  }

  /**
   * Re-read the cached prefix of a prior request so its entry outlives an idle gap.
   *
   * Built by the same prepare/payload path as `send` and otherwise sent unchanged:
   * `context_management` is rendered into the prompt (measured live: the compaction
   * edit adds tokens to the cached prefix), so dropping it would miss the entry this
   * refresh exists to keep. Only `max_tokens: 0` (prefill only), non-streaming, and no
   * `output_config.format` (rejected with `max_tokens: 0`; agent-loop requests never
   * carry one) and omission of the uncached tool payload tail differ.
   * The request is below its compaction trigger, so nothing
   * compacts. Never touches provider state; failures are logged, never thrown,
   * because a refresh is only an optimization.
   */
  override async refreshPromptCache(messages: readonly Message[], options: SendOptions): Promise<void | false> {
    if (this.refreshRejected.has(this._modelName)) return false;
    try {
      const profile = await this.profile(options.signal);
      const prepared = this.prepare(messages, options, profile, 'send');
      const payload = this.payload({ ...prepared, tail: [] }, { ...options, responseSchema: undefined }, profile, 'send');
      const message = await this.client.beta.messages.create(
        { ...payload, max_tokens: 0, stream: false },
        { signal: options.signal, timeout: 60_000 },
      );
      this.emitUsage(message, options, true);
      // A cold replay already incurred a new write. Do not keep speculating.
      if (!usageIterations(message.model, message.usage).some(i => i.cacheReadTokens > 0)) return false;
    } catch (error) {
      if (options.signal.aborted) return false;
      if (error instanceof Anthropic.BadRequestError) this.refreshRejected.add(this._modelName);
      logger.warn(`[ANTHROPIC] Prompt cache refresh failed for ${this._modelName}:`, error);
      return false;
    }
  }

  override async compactProviderState(
    messages: readonly Message[],
    options: SendOptions,
  ): Promise<ProviderCheckpointState | null> {
    const profile = await this.profile(options.signal);
    if (!profile.onDemandCompaction) return null;
    const prepared = this.prepare(messages, options, profile, 'compact');
    const replay = [...prepared.persisted, ...prepared.appended];
    // Summarizing mid tool round would orphan the pending tool_use from its results.
    if (!replay.length || endsWithUnansweredToolUse(replay)) return null;

    let response: Wire.BetaMessage;
    try {
      response = await this.runAuxiliary(
        () => this.stream(this.payload(prepared, options, profile, 'compact'), options),
        options.signal,
      );
    } catch (error) {
      if (!(error instanceof Anthropic.BadRequestError)) throw error;
      // Support was inferred, not published: remember the refusal and let the
      // caller build a portable checkpoint instead.
      this.profiles.set(this._modelName, { ...profile, onDemandCompaction: false });
      logger.warn(`[ANTHROPIC] ${this._modelName} rejected on-demand compaction; using portable checkpoints:`, error.message);
      return null;
    }
    const block = persistableContent(response.content).find(candidate => candidate.type === 'compaction');
    if (!block) {
      logger.warn(`[ANTHROPIC] On-demand compaction returned no compaction block (stop_reason ${response.stop_reason})`);
      return null;
    }

    return {
      kind: 'anthropic-messages',
      provider: 'anthropic',
      model: this._modelName,
      // The signed block is the canonical next window and is never altered.
      messages: [{ role: 'assistant', content: [block] }],
      coveredMessageIds: prepared.coveredMessageIds,
      ...(prepared.pendingAssistant ? { pendingAssistant: prepared.pendingAssistant } : {}),
      betas: this.betasFor(options.providerState, [BETA_ON_DEMAND_COMPACTION]),
    };
  }

  private runAuxiliary<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return runWithRetries<T>({
      attempt,
      signal,
      maxFailures: 3,
      maxTotalMs: 30 * 60 * 1000,
      onInterrupted: () => { throw abortError(); },
      onError: (error) => { throw error; },
    });
  }

  private betasFor(providerState: ProviderCheckpointState | undefined, extra: readonly string[]): string[] {
    const recorded = providerState?.kind === 'anthropic-messages' ? providerState.betas ?? [] : [];
    return [...new Set([...recorded, ...extra])];
  }

  /** Pieces shared by every request kind: tools, thinking and the betas they require. */
  private frame(options: SendOptions, profile: ModelProfile) {
    const thinking: Wire.BetaThinkingConfigAdaptive | undefined = profile.adaptiveThinking
      ? {
          type: 'adaptive',
          display: 'summarized',
          // A mismatched signed block is dropped instead of failing the whole request.
          block_binding: { prefix_mismatch_behavior: 'drop_block' },
        }
      : undefined;
    return {
      tools: toolDefinitions(options.functions),
      thinking,
      betas: this.betasFor(options.providerState, thinking ? [BETA_THINKING_BINDING] : []),
      effort: clampEffort(options.reasoningEffort ?? this._reasoningEffort, profile.efforts),
    };
  }

  private compactionTrigger(profile: ModelProfile): number | undefined {
    const window = Math.min(this.contextWindow, profile.maxInputTokens ?? Infinity);
    const outputReserve = Math.min(this._maxTokens, Math.max(2048, Math.floor(window * 0.12)));
    const safetyReserve = Math.max(512, Math.floor(window * 0.05));
    const trigger = Math.min(Math.floor(window * 0.8), window - outputReserve - safetyReserve);
    return trigger >= MIN_COMPACTION_TRIGGER ? trigger : undefined;
  }

  /**
   * Exact request body. Sampling parameters are never sent: current API
   * versions reject them, and forced tool_choice is rejected as well.
   */
  private payload(
    prepared: PreparedConversation,
    options: SendOptions,
    profile: ModelProfile,
    kind: RequestKind,
  ): Wire.MessageCreateParamsBase {
    const frame = this.frame(options, profile);
    const betas = new Set(frame.betas);
    const marked = withCacheBreakpoints(
      prepared.system,
      [...prepared.persisted, ...prepared.appended],
      prepared.persisted.length,
    );
    const outputConfig: Wire.BetaOutputConfig = {
      ...(frame.effort ? { effort: frame.effort } : {}),
      ...(kind === 'send' && options.responseSchema
        ? { format: { type: 'json_schema', schema: options.responseSchema.schema } }
        : {}),
    };
    // The API refuses the threshold edit alongside a signed on-demand compaction
    // block; once the stream starts from one, compaction stays on demand.
    const trigger = kind === 'send' && profile.thresholdCompaction && !startsFromSignedCompaction(prepared.persisted)
      ? this.compactionTrigger(profile)
      : undefined;
    const fallbacks = kind === 'send' && profile.fallbackModels.length > 0;
    if (trigger) betas.add(BETA_THRESHOLD_COMPACTION);
    if (fallbacks) betas.add(BETA_SERVER_FALLBACK);
    if (kind === 'compact') betas.add(BETA_ON_DEMAND_COMPACTION);

    return {
      model: this._modelName,
      max_tokens: Math.max(1, Math.min(
        options.dynamicMaxTokens ?? this._maxTokens,
        profile.maxOutputTokens ?? Infinity,
      )),
      // Markers sit on persistent content only; the request-only tail is never cached.
      messages: withEphemeralTail(marked.messages, prepared.tail),
      ...(marked.system ? { system: marked.system } : {}),
      ...(frame.tools.length ? { tools: frame.tools, tool_choice: { type: 'auto' as const } } : {}),
      ...(frame.thinking ? { thinking: frame.thinking } : {}),
      ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
      ...(trigger ? {
        context_management: { edits: [{ type: 'compact_20260112' as const, trigger: { type: 'input_tokens' as const, value: trigger } }] },
      } : {}),
      ...(fallbacks ? { fallbacks: 'default' as const } : {}),
      ...(kind === 'compact' ? { compaction: { type: 'summarize' as const } } : {}),
      ...(betas.size ? { betas: [...betas] } : {}),
    };
  }

  /** Always streams: the API requires it for large max_tokens. Chunks are emitted only when asked. */
  private async stream(payload: Wire.MessageCreateParamsBase, options: SendOptions): Promise<Wire.BetaMessage> {
    const activity: ActivityStream | undefined = options.activityStream ?? this.activityStream;
    try {
      const stream = this.client.beta.messages.stream(payload, { signal: options.signal });
      if (options.stream) {
        stream.on('text', chunk => {
          activity?.emit({
            id: `anthropic-text-${Date.now()}`,
            type: ActivityEventType.ASSISTANT_CHUNK,
            timestamp: Date.now(),
            parentId: options.parentId,
            data: { chunk },
          });
        });
        if (!options.suppressThinking) {
          stream.on('thinking', chunk => {
            activity?.emit({
              id: `anthropic-thinking-${Date.now()}`,
              type: ActivityEventType.THOUGHT_CHUNK,
              timestamp: Date.now(),
              parentId: options.parentId,
              data: { chunk, thinking: true },
            });
          });
        }
      }
      const message = await stream.finalMessage();
      this.emitUsage(message, options);
      return message;
    } catch (error) {
      throw transportError(error, options.signal);
    }
  }

  /** One event per billed request, including compaction passes and fallback attempts. */
  private emitUsage(message: Wire.BetaMessage, options: SendOptions, refresh = false): void {
    const iterations = usageIterations(message.model, message.usage);
    const sum = (pick: (iteration: (typeof iterations)[number]) => number) =>
      iterations.reduce((total, iteration) => total + pick(iteration), 0);
    const cost = computeUsageCost(message.model, message.usage);
    (options.activityStream ?? this.activityStream)?.emit({
      id: `anthropic-usage-${Date.now()}-${message.id}`,
      type: ActivityEventType.MODEL_USAGE,
      timestamp: Date.now(),
      parentId: options.parentId,
      data: {
        provider: 'anthropic',
        model: message.model,
        inputTokens: sum(i => i.inputTokens + i.cacheReadTokens + i.cacheWrite5mTokens + i.cacheWrite1hTokens),
        outputTokens: sum(i => i.outputTokens),
        cacheReadTokens: sum(i => i.cacheReadTokens),
        cacheWriteTokens: sum(i => i.cacheWrite5mTokens + i.cacheWrite1hTokens),
        ...(cost ?? {}),
        // An idle prefill wouldn't exist without caching. Its entire bill is overhead.
        ...(refresh && cost ? { cacheRefreshCostUsd: cost.costUsd, cacheSavingsUsd: -cost.costUsd } : {}),
      },
    });
  }

  private logInputTransformations(message: Wire.BetaMessage): void {
    for (const transformation of message.input_transformations ?? []) {
      if (transformation.reason === 'prefix_binding_mismatch') {
        logger.warn(`[ANTHROPIC] Thinking block at ${transformation.path} no longer matches its prefix (${transformation.type}); history was altered`);
      } else {
        // A model switch invalidates earlier signatures by design.
        logger.debug(`[ANTHROPIC] ${transformation.type} at ${transformation.path}: ${transformation.reason}`);
      }
    }
  }

  private usage(message: Wire.BetaMessage): NonNullable<LLMResponse['usage']> {
    const all = usageIterations(message.model, message.usage);
    const conversation = all.filter(isConversationIteration);
    const counted = conversation.length ? conversation : all;
    const sum = (pick: (iteration: (typeof all)[number]) => number) =>
      counted.reduce((total, iteration) => total + pick(iteration), 0);
    const cacheRead = sum(i => i.cacheReadTokens);
    const cacheWrite = sum(i => i.cacheWrite5mTokens + i.cacheWrite1hTokens);
    return {
      promptTokens: sum(i => i.inputTokens) + cacheRead + cacheWrite,
      completionTokens: sum(i => i.outputTokens),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      ...(computeUsageCost(message.model, message.usage) ?? {}),
    };
  }

  private toResult(message: Wire.BetaMessage, prepared: PreparedConversation, options: SendOptions): LLMResponse {
    this.logInputTransformations(message);
    const usage = this.usage(message);
    const streamed = options.stream
      ? { _content_was_streamed: true, _should_replace_streaming: true }
      : {};

    if (message.stop_reason === 'refusal') {
      // The partial turn is discarded: nothing is persisted, so the stream stays valid.
      const category = message.stop_details?.category;
      const explanation = message.stop_details?.explanation;
      return {
        role: 'assistant',
        content: '',
        finishReason: 'refusal',
        error: true,
        error_message: `The model declined this request${category ? ` (category: ${category})` : ''}.`
          + `${explanation ? ` ${explanation}` : ''} Try rephrasing the request or choosing a different model.`,
        suggestions: ['Rephrase the request', 'Switch to a different model with /model'],
        ...streamed,
        usage,
      };
    }

    const outputLimited = message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded';
    const content = persistableContent(message.content);
    // A turn cut off mid tool call ends in a tool_use whose input is incomplete.
    // Ally never runs it, so persisting it would leave a tool_use without a
    // tool_result. Dropping a trailing block leaves every earlier block's prefix intact.
    if (outputLimited && content.at(-1)?.type === 'tool_use') content.pop();
    const { text, thinking, toolCalls } = extractResponse(content);
    const compacted = content.some(block => block.type === 'compaction');
    const assistant: WireMessage[] = content.length
      ? [{ role: 'assistant', content: content as unknown as Wire.BetaContentBlockParam[] }]
      : [];
    const priorBetas = this.betasFor(options.providerState, compacted ? [BETA_THRESHOLD_COMPACTION] : []);

    return {
      role: 'assistant',
      content: text,
      ...(outputLimited ? { finishReason: 'length' } : {}),
      ...streamed,
      ...(toolCalls.length ? { tool_calls: toolCalls.map(call => ({ ...call, type: 'function' as const })) } : {}),
      ...(thinking ? { thinking } : {}),
      usage,
      providerState: {
        kind: 'anthropic-messages',
        provider: 'anthropic',
        model: this._modelName,
        // Everything sent (reminders included) plus the reply; a compaction block resets the stream.
        messages: compacted
          ? assistant
          : [...prepared.persisted, ...prepared.appended, ...assistant],
        coveredMessageIds: prepared.coveredMessageIds,
        ...(!compacted && prepared.lastDynamicContext ? { lastDynamicContext: prepared.lastDynamicContext } : {}),
        ...(assistant.length ? {
          pendingAssistant: { content: text, toolCallIds: toolCalls.map(call => call.id) },
        } : {}),
        ...(priorBetas.length ? { betas: priorBetas } : {}),
      } satisfies ProviderState,
      nativeCompaction: compacted,
    };
  }
}
