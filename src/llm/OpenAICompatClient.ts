/**
 * OpenAICompatClient - ModelClient for OpenAI-compatible /v1/chat/completions
 * backends (vLLM, llama.cpp's llama-server, LM Studio, TGI, and most cloud
 * open-model hosts, plus Ollama's own /v1 surface).
 *
 * Shares the retry policy, stream-read timeout, error classification, tool-call
 * repair/validation, and auth-header rule with OllamaClient via ./httpTransport,
 * ./toolCalls and ./requestHeaders. Only the wire format differs: this client
 * speaks SSE (`data: {...}`) with OpenAI-shaped messages and tool calls, where
 * tool-call arguments are JSON *strings* (not objects) in both directions.
 */

import { cacheTokens, emitOpenAIUsage } from './openAIUsage.js';
import { clampEffort } from '../config/reasoningEffort.js';
import {
  ModelClient,
  ModelClientConfig,
  SendOptions,
  LLMResponse,
  SamplingParams,
  type ModelRequestPreview,
} from './ModelClient.js';
import { Message, FunctionDefinition, ActivityEventType } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { logger } from '../services/Logger.js';
import { API_TIMEOUTS, ID_GENERATION, RETRY_CONFIG } from '../config/constants.js';
import { reasoningRequestFields, resolveModelProfile } from './modelProfile.js';
import { buildRequestHeaders } from './requestHeaders.js';
import { createHttpResponseError, httpRecoverySuggestions, readResponseJsonWithTimeout, readResponseTextWithTimeout, readWithTimeout, runWithRetries, StreamProgressDeadline } from './httpTransport.js';
import { validateToolCalls } from './toolCalls.js';
import { imageInputUnavailable, isImageInputRejection, prepareMessageImages } from './messageImages.js';
import { emitModelRetryActivity } from './retryActivity.js';

/** OpenAI chat-completions request payload (the subset we send). */
interface OpenAIPayload {
  model: string;
  messages: any[];
  stream: boolean;
  stream_options?: { include_usage: boolean };
  temperature?: number;
  max_tokens: number;
  top_p?: number;
  stop?: string[];
  // Non-standard but widely accepted by vLLM / llama.cpp; only sent when set.
  top_k?: number;
  min_p?: number;
  repetition_penalty?: number;
  reasoning_effort?: string;
  tools?: FunctionDefinition[];
  tool_choice?: string;
  response_format?: {
    type: 'json_schema';
    json_schema: NonNullable<SendOptions['responseSchema']>;
  };
}

/** Map an OpenAI `usage` object to our internal usage shape. */
function openAIUsage(u: any): LLMResponse['usage'] | undefined {
  if (!u) return undefined;
  const promptTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined;
  const completionTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined;
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  return { promptTokens, completionTokens, ...cacheTokens(u.prompt_tokens_details) };
}

export class OpenAICompatClient extends ModelClient {
  private _endpoint: string;
  private _modelName: string;
  private _temperature?: number;
  private _maxTokens: number;
  private _reasoningEffort?: string;
  private readonly sampling?: SamplingParams;
  private readonly requestHeaders: Record<string, string>;
  private apiUrl: string;
  private readonly activityStream?: ActivityStream;
  private _supportsImages?: boolean;

  private activeRequests: Map<string, AbortController> = new Map();

  constructor(config: ModelClientConfig) {
    super();
    this._endpoint = config.endpoint;
    this._modelName = config.modelName || '';
    this._temperature = config.temperature;
    this._maxTokens = config.maxTokens;
    this._reasoningEffort = config.reasoningEffort;
    this.sampling = config.sampling;
    this.requestHeaders = buildRequestHeaders({ apiKey: config.apiKey, headers: config.headers });
    this.activityStream = config.activityStream;
    this._supportsImages = config.supportsImages;
    this.apiUrl = this.buildApiUrl(this._endpoint);
  }

  get modelName(): string {
    return this._modelName;
  }

  get endpoint(): string {
    return this._endpoint;
  }

  /** Append /v1/chat/completions, tolerating endpoints already ending in /v1. */
  private buildApiUrl(endpoint: string): string {
    const base = endpoint.replace(/\/+$/, '');
    return /\/v1$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  }

  setEndpoint(newEndpoint: string): void {
    logger.debug(`[OPENAI_COMPAT] Changing endpoint from ${this._endpoint} to ${newEndpoint}`);
    this._endpoint = newEndpoint;
    this.apiUrl = this.buildApiUrl(newEndpoint);
  }

  setModelName(newModelName: string): void {
    logger.debug(`[OPENAI_COMPAT] Changing model from ${this._modelName} to ${newModelName}`);
    this._modelName = newModelName;
  }

  override setSupportsImages(supportsImages: boolean | undefined): void {
    this._supportsImages = supportsImages;
  }

  setTemperature(newTemperature: number | undefined): void {
    this._temperature = newTemperature;
  }

  // OpenAI-compatible servers own the context window (num_ctx is set at model
  // load, not per request), so there is nothing client-side to update. Present
  // as a no-op to satisfy callers that adjust context size at runtime.
  setContextSize(_newContextSize: number): void {
    /* no-op for /v1 backends */
  }

  setMaxTokens(newMaxTokens: number): void {
    this._maxTokens = newMaxTokens;
  }

  setReasoningEffort(newReasoningEffort: string | undefined): void {
    this._reasoningEffort = newReasoningEffort;
  }

  async close(): Promise<void> {
    for (const [, controller] of this.activeRequests.entries()) {
      controller.abort();
    }
    this.activeRequests.clear();
  }

  async send(messages: readonly Message[], options: SendOptions): Promise<LLMResponse> {
    const { functions, stream = false, temperature, parentId, suppressThinking = false, dynamicMaxTokens, signal } = options;
    const eventStream: ActivityStream | undefined = options.activityStream ?? this.activityStream;

    const requestId = `req-${Date.now()}-${Math.random().toString(ID_GENERATION.RANDOM_STRING_RADIX).substring(ID_GENERATION.RANDOM_STRING_SUBSTRING_START, ID_GENERATION.RANDOM_STRING_SUBSTRING_START + ID_GENERATION.RANDOM_STRING_LENGTH_LONG)}`;
    let payload = this.preparePayload(messages, functions, stream, temperature, dynamicMaxTokens, options.responseSchema, options.reasoningEffort);
    let requestContainsImages = payload.messages.some(message =>
      Array.isArray(message.content)
      && message.content.some((part: any) => part?.type === 'image_url')
    );
    if (this._supportsImages === false) imageInputUnavailable(messages, this.modelName, options, this.activityStream);
    let usedImageFallback = false;

    try {
      const result = await runWithRetries<LLMResponse>({
        allowFailover: options.allowFailover,
        signal,
        maxFailures: options.retryPolicy === 'foreground' ? RETRY_CONFIG.MAX_CONSECUTIVE_FAILURES : 3,
        maxTotalMs: RETRY_CONFIG.MAX_TOTAL_REQUEST_TIME,
        onRetry: (label, delaySec, attemptNum) => {
          logger.debug(`[OPENAI_COMPAT] ${label} on request ${requestId}, retrying in ${delaySec}s (attempt ${attemptNum})...`);
          emitModelRetryActivity(eventStream, {
            requestId,
            label,
            delaySeconds: delaySec,
            attempt: attemptNum,
            parentId,
          });
        },
        onInterrupted: () => ({ role: 'assistant', content: '', interrupted: true }),
        onError: (error: any) => {
          return this.handleRequestError(error);
        },
        attempt: async (attempt) => {
          const execute = async (): Promise<LLMResponse> => validateToolCalls(
            await this.executeRequest(requestId, payload, stream, attempt, signal, parentId, suppressThinking, eventStream)
          );

          try {
            return await execute();
          } catch (error) {
            if (usedImageFallback || !isImageInputRejection(error, requestContainsImages)) throw error;
            logger.debug('[OPENAI_COMPAT] Model rejected image input; retrying without attachments');
            imageInputUnavailable(messages, this.modelName, options, this.activityStream, true);
            this._supportsImages = false;
            usedImageFallback = true;
            payload = this.preparePayload(messages, functions, stream, temperature, dynamicMaxTokens, options.responseSchema, options.reasoningEffort);
            requestContainsImages = false;
            return execute();
          }
        },
      });
      emitOpenAIUsage(eventStream, requestId, parentId, 'openai-compatible', this.modelName, result.usage);
      return result;
    } finally {
      this.activeRequests.delete(requestId);
    }
  }

  override previewRequest(messages: readonly Message[], options: SendOptions): ModelRequestPreview {
    const { functions, stream = false, temperature, dynamicMaxTokens } = options;
    return {
      provider: 'openai-compat',
      url: this.apiUrl,
      payload: this.preparePayload(
        messages,
        functions,
        stream,
        temperature,
        dynamicMaxTokens,
        options.responseSchema,
        options.reasoningEffort,
      ) as unknown as Record<string, unknown>,
    };
  }

  /** Build the OpenAI-shaped request payload from internal messages/functions. */
  private preparePayload(
    messages: readonly Message[],
    functions?: FunctionDefinition[],
    stream: boolean = false,
    temperature?: number,
    dynamicMaxTokens?: number,
    responseSchema?: SendOptions['responseSchema'],
    reasoningEffort = this._reasoningEffort,
  ): OpenAIPayload {
    const payload: OpenAIPayload = {
      model: this._modelName,
      messages: prepareMessageImages(messages, this._supportsImages).map(m => this.toOpenAIMessage(m)),
      stream,
      max_tokens: dynamicMaxTokens ?? this._maxTokens,
    };
    const effectiveTemperature = temperature ?? this._temperature;
    if (responseSchema) {
      payload.response_format = { type: 'json_schema', json_schema: responseSchema };
    }
    if (effectiveTemperature !== undefined) {
      payload.temperature = effectiveTemperature;
    }

    // Ask the server to emit a final usage chunk for token calibration.
    if (stream) {
      payload.stream_options = { include_usage: true };
    }

    if (this.sampling) {
      const { top_p, top_k, min_p, repeat_penalty, stop } = this.sampling;
      if (top_p !== undefined) payload.top_p = top_p;
      if (top_k !== undefined) payload.top_k = top_k;
      if (min_p !== undefined) payload.min_p = min_p;
      if (repeat_penalty !== undefined) payload.repetition_penalty = repeat_penalty;
      if (stop !== undefined && stop.length > 0) payload.stop = stop;
    }

    // Only gpt-oss-style backends and models flagged openAIReasoningEffort take
    // reasoning_effort over the /v1 API; the `think` boolean is Ollama-native and
    // has no /v1 equivalent, so it is omitted.
    const profile = resolveModelProfile(this._modelName);
    const reasoning = reasoningRequestFields(profile, clampEffort(reasoningEffort, 'high'));
    if (reasoning.reasoning_effort) {
      payload.reasoning_effort = reasoning.reasoning_effort;
    } else if (profile.reasoningControl?.openAIReasoningEffort && reasoningEffort) {
      payload.reasoning_effort = clampEffort(reasoningEffort, 'high');
    }

    if (functions && functions.length > 0) {
      payload.tools = functions;
      payload.tool_choice = 'auto';
    }

    return payload;
  }

  /**
   * Convert an internal message to OpenAI chat-completions shape. The key
   * differences from the native format: tool-call arguments are serialized to
   * JSON strings, native `thinking` is dropped (not a request field), and images
   * become a multimodal content array.
   */
  private toOpenAIMessage(m: Message): any {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content ?? '' };
    }

    if (m.role === 'assistant') {
      const out: any = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments: typeof tc.function.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {}),
          },
        }));
        // OpenAI allows null content alongside tool calls.
        if (!m.content) out.content = null;
      }
      return out;
    }

    // system / user
    if (m.role === 'user' && m.images && m.images.length > 0) {
      const parts: any[] = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const img of m.images) {
        const url = img.startsWith('data:') ? img : `data:image/png;base64,${img}`;
        parts.push({ type: 'image_url', image_url: { url } });
      }
      return { role: 'user', content: parts };
    }

    return { role: m.role, content: m.content ?? '' };
  }

  private async executeRequest(
    requestId: string,
    payload: OpenAIPayload,
    stream: boolean,
    attempt: number,
    callerSignal: AbortSignal,
    parentId?: string,
    suppressThinking?: boolean,
    eventStream?: ActivityStream
  ): Promise<LLMResponse> {
    const abortController = new AbortController();
    this.activeRequests.set(requestId, abortController);

    if (callerSignal.aborted) abortController.abort();
    const onCallerAbort = () => abortController.abort();
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });

    const timeout = Math.min(
      API_TIMEOUTS.LLM_REQUEST_BASE + attempt * API_TIMEOUTS.LLM_REQUEST_RETRY_INCREMENT,
      RETRY_CONFIG.MAX_LLM_TIMEOUT
    );
    let responseTimedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        responseTimedOut = true;
        abortController.abort();
        reject(new Error('Request timeout'));
      }, timeout);
    });

    try {
      const fetchPromise = fetch(this.apiUrl, {
        method: 'POST',
        headers: this.requestHeaders,
        body: JSON.stringify(payload),
        signal: abortController.signal,
      });

      const response = await Promise.race([fetchPromise, timeoutPromise]);
      clearTimeout(timeoutHandle);

      if (!response.ok) {
        const errorText = await readResponseTextWithTimeout(response, timeout, abortController);
        throw createHttpResponseError(response.status, errorText, response.headers?.get?.('retry-after') ?? null);
      }

      return stream
        ? await this.parseStreamingResponse(requestId, response, callerSignal, parentId, suppressThinking, eventStream)
        : this.parseNonStreamingResponse(
            await readResponseJsonWithTimeout(response, timeout, abortController),
            requestId,
            parentId,
            suppressThinking,
            eventStream,
          );
    } catch (error: any) {
      if (responseTimedOut && error?.name === 'AbortError') {
        throw new Error('Request timeout', { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timeoutHandle);
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  /** Parse an SSE stream of chat-completion chunks into a single response. */
  private async parseStreamingResponse(
    requestId: string,
    response: Response,
    callerSignal: AbortSignal,
    parentId?: string,
    suppressThinking?: boolean,
    eventStream: ActivityStream | undefined = this.activityStream
  ): Promise<LLMResponse> {
    if (!response.body) throw new Error('Response body is null');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let thinking = '';
    let contentWasStreamed = false;
    let finishReason: string | undefined;
    let usage: LLMResponse['usage'] | undefined;
    const progressDeadline = new StreamProgressDeadline();

    const interruptedResponse = (): LLMResponse => ({
      role: 'assistant',
      content,
      thinking: thinking || undefined,
      interrupted: true,
      _content_was_streamed: contentWasStreamed,
    });
    // Tool calls arrive incrementally, keyed by their `index`; arguments are
    // concatenated as raw JSON-string fragments and parsed during validation.
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    /**
     * Accumulated tool calls in internal shape, with `arguments` left as the raw
     * accumulated JSON string. `repairSingleToolCall` parses that string and
     * assigns a unique id, and reports a malformed call to the model instead of
     * dropping it silently.
     */
    const toolCallsSoFar = (): LLMResponse['tool_calls'] => {
      if (toolAcc.size === 0) return undefined;
      return [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => ({
          id: entry.id,
          type: 'function',
          function: { name: entry.name, arguments: entry.args },
        })) as unknown as LLMResponse['tool_calls'];
    };

    try {
      streamLoop: while (true) {
        if (callerSignal.aborted) {
          return interruptedResponse();
        }

        // A server can open the stream and then stall without closing it; the
        // overall request budget is only checked between attempts, so each read
        // is bounded here.
        const { done, value } = await readWithTimeout(reader, progressDeadline.nextReadTimeout());
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = done ? '' : lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            progressDeadline.progress();
            break streamLoop;
          }

          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            logger.debug('[OPENAI_COMPAT] Skipping unparseable SSE chunk:', data.substring(0, 200));
            continue;
          }

          // Usage may arrive on a trailing chunk with an empty choices array.
          if (chunk.usage) {
            usage = openAIUsage(chunk.usage);
            progressDeadline.progress();
          }

          const choice = chunk.choices?.[0];
          if (typeof choice?.finish_reason === 'string') {
            finishReason = choice.finish_reason;
            progressDeadline.progress();
          }
          const delta = choice?.delta;
          if (!delta) continue;

          if (delta.content) {
            progressDeadline.progress();
            content += delta.content;
            contentWasStreamed = true;
            eventStream?.emit({
              id: `assistant-${requestId}-${Date.now()}`,
              type: ActivityEventType.ASSISTANT_CHUNK,
              timestamp: Date.now(),
              data: { chunk: delta.content },
            });
          }

          // vLLM and some servers surface native reasoning as reasoning_content.
          const reasoningChunk = delta.reasoning_content || delta.reasoning;
          if (reasoningChunk) {
            progressDeadline.progress();
            thinking += reasoningChunk;
            if (!suppressThinking) {
              eventStream?.emit({
                id: `thinking-${requestId}-${Date.now()}`,
                type: ActivityEventType.THOUGHT_CHUNK,
                timestamp: Date.now(),
                data: { chunk: reasoningChunk },
              });
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            if (delta.tool_calls.length > 0) progressDeadline.progress();
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const entry = toolAcc.get(idx) ?? { id: '', name: '', args: '' };
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name = tc.function.name;
              if (tc.function?.arguments) entry.args += tc.function.arguments;
              toolAcc.set(idx, entry);
            }
          }
        }
        if (done) break;
      }
    } catch (error: any) {
      // An owner abort rejects an in-flight reader.read() before the loop can
      // observe signal.aborted. Classify from the owner signal, not the generic
      // AbortError, so interjections never masquerade as transport failures.
      if (callerSignal.aborted) {
        logger.debug('[OPENAI_COMPAT] Streaming interrupted for request:', requestId);
        return interruptedResponse();
      }

      // Mid-stream failure. Once content has reached the UI, retrying from
      // scratch would append a second response to the ASSISTANT_CHUNK events
      // already emitted, so hand back what we have and let ResponseProcessor
      // continue from it. With nothing streamed yet, let the transport retry.
      if (!contentWasStreamed) throw error;

      logger.debug('[OPENAI_COMPAT] Mid-stream error with partial response - returning partial data');
      return {
        role: 'assistant',
        content,
        tool_calls: toolCallsSoFar(),
        thinking: thinking || undefined,
        error: true,
        partial: true,
        error_message: `Response interrupted: ${error.message}`,
        _content_was_streamed: contentWasStreamed,
      } as LLMResponse;
    } finally {
      if (!callerSignal.aborted) {
        try {
          await reader.cancel?.();
        } catch (cleanupError) {
          logger.debug('[OPENAI_COMPAT] Stream reader cleanup failed:', cleanupError);
        }
      }
      reader.releaseLock?.();
    }

    if (thinking && !suppressThinking) {
      eventStream?.emit({
        id: `thinking-complete-${requestId}`,
        type: ActivityEventType.THOUGHT_COMPLETE,
        timestamp: Date.now(),
        parentId,
        data: { thinking },
      });
    }

    const result: LLMResponse = { role: 'assistant', content };
    if (finishReason) result.finishReason = finishReason;
    if (thinking) result.thinking = thinking;
    if (usage) result.usage = usage;
    const toolCalls = toolCallsSoFar();
    if (toolCalls && toolCalls.length > 0) result.tool_calls = toolCalls;
    if (contentWasStreamed) {
      result._content_was_streamed = true;
      result._should_replace_streaming = true;
    }
    return result;
  }


  private parseNonStreamingResponse(
    data: any,
    requestId: string,
    parentId?: string,
    suppressThinking?: boolean,
    eventStream: ActivityStream | undefined = this.activityStream
  ): LLMResponse {
    const message = data.choices?.[0]?.message || {};
    const result: LLMResponse = { role: 'assistant', content: message.content || '' };
    const finishReason = data.choices?.[0]?.finish_reason;
    if (typeof finishReason === 'string') result.finishReason = finishReason;

    const reasoning = message.reasoning_content || message.reasoning;
    if (reasoning) {
      result.thinking = reasoning;
      if (eventStream && !suppressThinking) {
        eventStream.emit({
          id: `thinking-complete-${requestId}`,
          type: ActivityEventType.THOUGHT_COMPLETE,
          timestamp: Date.now(),
          parentId,
          data: { thinking: reasoning },
        });
      }
    }

    // Emitted in internal shape with `arguments` untouched (string or object);
    // the shared repair pass parses, re-ids, and validates them.
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      result.tool_calls = message.tool_calls.map((tc: any) => ({
        id: tc.id || '',
        type: 'function',
        function: {
          name: tc.function?.name || '',
          arguments: tc.function?.arguments ?? {},
        },
      })) as unknown as LLMResponse['tool_calls'];
    }

    if (data.usage) {
      const usage = openAIUsage(data.usage);
      if (usage) result.usage = usage;
    }

    return result;
  }

  private handleRequestError(error: any): LLMResponse {
    const errorMsg = error?.message || String(error);
    const suggestions = httpRecoverySuggestions(error) ?? [
      'Verify the endpoint exposes an OpenAI-compatible /v1/chat/completions API',
      'Check the api_key / Authorization header if the endpoint requires auth',
      'Confirm the model name matches one served by the endpoint',
    ];
    return {
      role: 'assistant',
      content: `Error communicating with OpenAI-compatible endpoint: ${errorMsg}\n\nSuggested fixes:\n${suggestions.map(s => `- ${s}`).join('\n')}`,
      error: true,
      suggestions,
    };
  }

}
