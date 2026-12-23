/**
 * ModelClient - Abstract interface for LLM providers
 *
 * Defines the contract that all LLM backend implementations must follow.
 * Supports both streaming and non-streaming modes, function calling, and cancellation.
 *
 * @example
 * ```typescript
 * const client = new OllamaClient({ endpoint: 'http://localhost:11434' });
 * const response = await client.send(messages, { functions, stream: true });
 * ```
 */

import { Message, FunctionDefinition } from '../types/index.js';
import type { ProviderCheckpointState } from '../agent/compaction/types.js';
import type { ModelTransport } from '../config/providers.js';

/**
 * Sampling parameters beyond temperature. Every field is optional: when a field
 * is undefined the backend's own model-tuned default is preserved (for Ollama,
 * the value baked into the model's Modelfile). Only explicitly-set fields are
 * sent, so configuring these never silently overrides a model's curated defaults.
 */
export interface SamplingParams {
  /** Nucleus sampling cutoff (0-1). */
  top_p?: number;
  /** Top-k sampling cutoff (0 disables). */
  top_k?: number;
  /** Min-p sampling cutoff (0-1). */
  min_p?: number;
  /** Repetition penalty (1.0 = none). */
  repeat_penalty?: number;
  /** Stop sequences that halt generation. */
  stop?: string[];
}

/**
 * Options for sending messages to the LLM
 */
export interface SendOptions {
  /** Vision-only requests must never silently retry without the attachment. */
  requireImages?: boolean;
  onImageUnavailable?: () => void;
  /** Return a definite first-attempt connection failure to the route owner. */
  allowFailover?: boolean;
  /** Function definitions for tool calling */
  functions?: FunctionDefinition[];
  /** Enable streaming responses */
  stream?: boolean;
  /** Temperature for response generation (0.0 to 2.0, higher = more creative) */
  temperature?: number;
  /** Parent call ID for associating events with specific agents/tool calls */
  parentId?: string;
  /** Suppress thinking display (for background services like title generation) */
  suppressThinking?: boolean;
  /**
   * Per-request ActivityStream override for thinking/assistant content events.
   * The model client is shared across agents, so it captured the root stream at
   * construction. A sub-agent passes its own scoped stream here so its reasoning
   * and response content stay isolated from the main conversation. Falls back to
   * the construction-time stream when omitted. Typed 'any' to avoid a circular
   * dependency (matches ModelClientConfig.activityStream).
   */
  activityStream?: any;
  /**
   * Dynamic max tokens calculated from remaining context.
   * When provided, overrides the client's static maxTokens for this request.
   * Calculated as: floor((contextSize - inputTokens) * 0.9)
   */
  dynamicMaxTokens?: number;
  /**
   * Abort signal owned by the caller (the agent or service issuing the request).
   *
   * Cancellation is owner-scoped: aborting this signal cancels ONLY this request,
   * never other in-flight requests that happen to share the same client instance.
   * Every caller must supply one — there is no global "cancel everything" path.
   */
  signal: AbortSignal;
  /** Override reasoning for this request only, without mutating the shared model. */
  reasoningEffort?: string;
  /** Foreground objectives retry transient transport failures until cancelled. */
  retryPolicy?: 'foreground' | 'auxiliary';
  /** Provider-owned stateless conversation items from the active checkpoint. */
  providerState?: ProviderCheckpointState;
  /** Strict structured-output contract for providers that support JSON Schema. */
  responseSchema?: {
    name: string;
    schema: Record<string, unknown>;
    /** Require exact schema output and preserve malformed replies for caller validation. */
    strict?: boolean;
  };
}

/** Provider-ready request captured before transport headers are applied. */
export interface ModelRequestPreview {
  /** Concrete wire protocol, independent of persisted checkpoint identifiers. */
  provider: ModelTransport;
  /** Exact endpoint that would receive the payload. */
  url: string;
  /** JSON-serializable body after message/tool/provider normalization. */
  payload: Record<string, unknown>;
}

/**
 * Response from the LLM
 */
export interface LLMResponse {
  /** Always 'assistant' for model responses */
  role: 'assistant';
  /** Text content of the response */
  content: string;
  /** Provider-reported reason generation stopped (for example `stop` or `length`). */
  finishReason?: string;
  /** Tool calls requested by the model */
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: Record<string, any>;
    };
  }>;
  /** Native reasoning trace (for models that support it) */
  thinking?: string;
  /** When the reasoning started and ended, for clients that report it. */
  thoughtTiming?: { thinkingStartTime?: number; thinkingEndTime: number };
  /** Internal flag indicating content was streamed */
  _content_was_streamed?: boolean;
  /** Internal flag for UI coordination */
  _should_replace_streaming?: boolean;
  /** Indicates if the request was interrupted */
  interrupted?: boolean;
  /** Indicates if an error occurred */
  error?: boolean;
  /** Error suggestions for the user */
  suggestions?: string[];
  /** Validation errors for tool calls */
  validation_errors?: string[];
  /** Flag indicating tool call validation failed */
  tool_call_validation_failed?: boolean;
  /** Flag indicating this is a partial response (interrupted by error mid-stream) */
  partial?: boolean;
  /** Error message for partial/interrupted responses */
  error_message?: string;
  /**
   * Server-reported token accounting, when the backend provides it (Ollama's
   * prompt_eval_count/eval_count, OpenAI's usage.prompt_tokens/completion_tokens).
   * This is ground truth for the model's actual tokenizer and is used to
   * calibrate the local estimator — far more reliable than any static heuristic.
   */
  usage?: {
    /** Tokens the model saw in the prompt (the full request). */
    promptTokens?: number;
    /** Tokens the model generated. */
    completionTokens?: number;
    /** Prompt tokens served from the provider's prompt cache (included in promptTokens). */
    cacheReadTokens?: number;
    /** Prompt tokens written to the provider's prompt cache (included in promptTokens). */
    cacheWriteTokens?: number;
    /**
     * Billed cost of this request in US dollars, when the transport knows its
     * provider's pricing. Includes every billed iteration (compaction, fallback).
     */
    costUsd?: number;
    /** What prompt caching saved versus uncached input pricing, in US dollars. */
    cacheSavingsUsd?: number;
  };
  /** Canonical provider state to persist for the next turn. */
  providerState?: ProviderCheckpointState;
  /** True when the provider emitted a native compaction item in this response. */
  nativeCompaction?: boolean;
}

/**
 * Configuration for model client initialization
 */
export interface ModelClientConfig {
  /** API endpoint URL */
  endpoint: string;
  /** Model identifier */
  modelName: string | null;
  /** Sampling temperature. Unset preserves the backend/model default. */
  temperature?: number;
  /** Context window size in tokens */
  contextSize: number;
  /** Maximum tokens to generate */
  maxTokens: number;
  /** Keep-alive duration in seconds (optional) */
  keepAlive?: number;
  /** Reasoning effort level for reasoning models: "low", "medium", "high" (optional) */
  reasoningEffort?: string;
  /** Additional sampling parameters (optional; unset fields preserve model defaults) */
  sampling?: SamplingParams;
  /** Bearer token for authenticated endpoints (cloud / remote OpenAI-compatible). */
  apiKey?: string;
  /** Extra HTTP headers merged into every request (optional). */
  headers?: Record<string, string>;
  /** Activity stream for emitting events (optional) */
  activityStream?: any; // Using 'any' to avoid circular dependency
  /** Cached model capability. Undefined means the provider capability is unknown. */
  supportsImages?: boolean;
}

/**
 * Abstract base class for LLM clients
 *
 * Provides a standard interface for interacting with different LLM backends.
 * Implementations must handle:
 * - Message sending with function calling support
 * - Streaming responses
 * - Error handling and retry logic
 * - Cancellation/interruption
 */
export abstract class ModelClient {
  /** Plaintext reasoning sent by this transport, conservatively budgeted when rendering is uncertain.
   * Internal/UI traces and opaque provider items are not plaintext request costs.
   */
  getReplayedReasoningText(_message: Message): string | undefined {
    return undefined;
  }

  /** Stable transport identifier used in persisted checkpoints. */
  get providerId(): string {
    return 'chat';
  }

  get capabilities(): ModelClientCapabilities {
    return {
      nativeCompaction: false,
      exactInputTokens: false,
      opaqueReasoningReplay: false,
    };
  }
  /**
   * Send messages to the LLM and receive a response
   *
   * @param messages - Conversation history
   * @param options - Send options (functions, streaming, retries)
   * @returns Promise resolving to the LLM's response
   *
   * @example
   * ```typescript
   * const response = await client.send(
   *   [{ role: 'user', content: 'Hello!' }],
   *   { stream: false }
   * );
   * ```
   */
  abstract send(messages: readonly Message[], options: SendOptions): Promise<LLMResponse>;

  /**
   * Build the exact provider-ready request without sending it.
   *
   * Implementations override this when their request is JSON-serializable. The
   * method is used by diagnostics and evaluations so request snapshots cannot
   * drift from the production serialization path.
   */
  previewRequest(
    _messages: readonly Message[],
    _options: SendOptions,
  ): ModelRequestPreview | null {
    return null;
  }

  /** Exact provider-side count of the request, when supported. */
  async countInput(_messages: readonly Message[], _options: SendOptions): Promise<number | null> {
    return null;
  }

  /**
   * Re-read the cached prefix of a previous request without generating, so its
   * cache entry outlives an idle gap. `messages` and `options` must be exactly
   * those of that request. Return false to stop refreshing this snapshot after
   * a miss or failure. No-op unless the capabilities declare `promptCacheTtlMs`.
   */
  async refreshPromptCache(_messages: readonly Message[], _options: SendOptions): Promise<void | false> {}

  /** Provider-native stateless compaction, when supported. */
  async compactProviderState(
    _messages: readonly Message[],
    _options: SendOptions,
  ): Promise<ProviderCheckpointState | null> {
    return null;
  }

  /**
   * Get the current model name
   */
  abstract get modelName(): string;

  /**
   * Get the API endpoint URL
   */
  abstract get endpoint(): string;

  /**
   * Update the model name at runtime (optional)
   *
   * Allows changing which model to use without recreating the client.
   * The next request will use the new model.
   */
  abstract setModelName?(newModelName: string): void;

  /**
   * Update the API endpoint URL at runtime (optional)
   */
  abstract setEndpoint?(newEndpoint: string): void;

  /** Update the selected model's cached image-input capability (optional). */
  setSupportsImages?(_supportsImages: boolean | undefined): void {
    // Providers that do not send image input need no runtime state.
  }

  /**
   * Close the client and cleanup resources (optional)
   *
   * Aborts any still-in-flight requests as part of process/session teardown.
   * This is shutdown only — per-request cancellation is done by aborting the
   * `signal` passed to `send()`, not here.
   */
  abstract close?(): Promise<void>;
}

export interface ModelClientCapabilities {
  nativeCompaction: boolean;
  exactInputTokens: boolean;
  opaqueReasoningReplay: boolean;
  /**
   * The provider caches the exact request prefix, and tool schemas and the
   * system prompt render at its start: any change to either mid-conversation
   * re-bills the whole context (and drops replayed reasoning). Callers should
   * keep the tool surface append-only and the system prompt fixed within a
   * context window.
   */
  stablePromptPrefix?: boolean;
  /** Can send a request-only user suffix after the cached conversation prefix. */
  uncachedUserTail?: boolean;
  /**
   * Lifetime of a provider prompt-cache entry, measured from the start of the
   * request that wrote or last read it. Present only when `refreshPromptCache`
   * can extend it.
   */
  promptCacheTtlMs?: number;
}
