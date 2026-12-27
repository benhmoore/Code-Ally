import { emitModelUsage } from './emitModelUsage.js';
import { cacheTokens, openAICost } from './openAIUsage.js';
import { clampEffort, RESPONSES_REASONING_MODEL } from '../config/reasoningEffort.js';
import type OpenAI from 'openai';
import { apiBase, openAIClient } from './openAIClient.js';
import {
  ModelClient,
  type LLMResponse,
  type ModelClientCapabilities,
  type ModelClientConfig,
  type ModelRequestPreview,
  type SendOptions,
} from './ModelClient.js';
import type { FunctionDefinition, Message, ToolCall } from '../types/index.js';
import { ActivityEventType } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { ProviderCheckpointState } from '../agent/compaction/types.js';
import { parseToolCallArguments } from './FunctionCalling.js';
import { runWithRetries } from './httpTransport.js';
import { ModelRequestError } from './modelFailure.js';
import { ID_GENERATION, RETRY_CONFIG } from '../config/constants.js';
import { imageInputUnavailable, isImageInputRejection, prepareMessageImages } from './messageImages.js';
import { ephemeralToolPayload, persistentMessage } from '../utils/messagePersistence.js';
import { emitModelRetryActivity } from './retryActivity.js';

interface PreparedInput {
  input: any[];
  baseItems: any[];
  persistentInput: any[];
  coveredMessageIds: string[];
  pendingAssistant?: { content: string; toolCallIds: string[] };
  instructions?: string;
}

function cacheMode(model: string) {
  const version = /^gpt-(5|6)(?:\.(\d+))?(?:-|$)/i.exec(model);
  const minor = Number(version?.[2] ?? 0);
  if (!version || (version[1] === '5' && minor < 6)) return undefined;
  return version[1] === '6' && minor >= 2 ? 'developer' : 'explicit';
}

// Only mark durable boundaries. The default implicit write lands on the
// trailing user-role reminder, which disappears before the next tool turn.
// Keep the previous boundary for lookup and add one for the new batch.
// https://developers.openai.com/api/docs/guides/prompt-caching
function requestInput(model: string, prepared: PreparedInput, counting: boolean) {
  const cache = cacheMode(model);
  const input = [...prepared.input];
  let instructions = prepared.instructions;
  if (cache) {
    const baseEnd = prepared.baseItems.length;
    const durableEnd = baseEnd + prepared.persistentInput.length;
    // Walk each batch backwards so only its last eligible block is marked.
    // Normalize older strings too, keeping their representation stable as
    // breakpoints move. Never mutate canonical replay or ephemeral payloads.
    for (const [start, end] of [[0, baseEnd], [baseEnd, durableEnd]] as const) {
      let mark = !counting;
      for (let i = end - 1; i >= start; i--) {
        const item = input[i];
        if (item.type !== 'function_call_output' && item.role !== 'user') continue;
        const key = item.type === 'function_call_output' ? 'output' : 'content';
        const value = item[key];
        const parts = typeof value === 'string' && value ? [{ type: 'input_text', text: value }] : value;
        if (!Array.isArray(parts) || !parts.length) continue;
        if (mark) {
          const last = { ...parts.at(-1), prompt_cache_breakpoint: { mode: 'explicit' } };
          input[i] = { ...item, [key]: [...parts.slice(0, -1), last] };
          mark = false;
        } else if (parts !== value) {
          input[i] = { ...item, [key]: parts };
        }
      }
    }

    // GPT-6.2+ bills top-level instructions uncached. Rebuild the developer
    // prefix on every request so it never accumulates in saved history.
    if (cache === 'developer' && instructions) {
      input.unshift({ type: 'message', role: 'developer', content: [{
        type: 'input_text', text: instructions,
        ...(!counting ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
      }] });
      instructions = undefined;
    }
  }
  return {
    input,
    ...(instructions ? { instructions } : {}),
    ...(cache && !counting ? { prompt_cache_options: { mode: 'explicit' } } : {}),
  };
}

// The SDK decorates streamed output even when parsing is disabled. These
// fields are invalid Responses input, including when replaying old sessions.
function replayItem(item: any): any {
  if (item?.type === 'function_call' && 'parsed_arguments' in item) {
    const { parsed_arguments: _, ...call } = item;
    return call;
  }
  if (item?.type === 'message' && Array.isArray(item.content)
    && item.content.some((part: any) => part?.parsed !== undefined)) {
    return { ...item, content: item.content.map(({ parsed: _, ...part }: any) => part) };
  }
  return item;
}

function assistantMatches(
  message: Message,
  pending: { content: string; toolCallIds: string[] },
): boolean {
  if (message.role !== 'assistant') return false;
  const ids = (message.tool_calls ?? []).map(call => call.id);
  return message.content === pending.content
    && ids.length === pending.toolCallIds.length
    && ids.every((id, index) => id === pending.toolCallIds[index]);
}

/** Official Responses API transport with locally persisted, store:false item replay. */
export class OpenAIResponsesClient extends ModelClient {
  private _client?: OpenAI;
  private get client(): OpenAI {
    return this._client ??= this.createClient();
  }
  private _endpoint: string;
  private _modelName: string;
  private _temperature?: number;
  private _maxTokens: number;
  private _reasoningEffort?: string;
  private readonly apiKey?: string;
  private readonly activityStream?: ActivityStream;
  private contextWindow: number;
  private _supportsImages?: boolean;

  constructor(config: ModelClientConfig) {
    super();
    this._endpoint = config.endpoint;
    this._modelName = config.modelName ?? '';
    this._temperature = config.temperature;
    this._maxTokens = config.maxTokens;
    this._reasoningEffort = config.reasoningEffort;
    this.contextWindow = config.contextSize;
    this.apiKey = config.apiKey;
    this.activityStream = config.activityStream;
    this._supportsImages = config.supportsImages;
  }

  override get providerId(): string {
    return 'openai-responses';
  }

  override get capabilities(): ModelClientCapabilities {
    // OpenAI exposes no separate cache refresh operation.
    return {
      nativeCompaction: true, exactInputTokens: true, opaqueReasoningReplay: true, stablePromptPrefix: true,
      ...(cacheMode(this._modelName) && { uncachedUserTail: true }),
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
  }
  setTemperature(temperature: number | undefined): void { this._temperature = temperature; }
  setMaxTokens(maxTokens: number): void { this._maxTokens = maxTokens; }
  setContextSize(contextWindow: number): void { this.contextWindow = contextWindow; }
  setReasoningEffort(effort: string | undefined): void { this._reasoningEffort = effort; }

  async close(): Promise<void> {
    // The SDK owns no persistent resources that require explicit teardown.
  }

  private createClient(): OpenAI {
    return openAIClient(this._endpoint, this.apiKey, RETRY_CONFIG.MAX_LLM_TIMEOUT);
  }

  async send(messages: readonly Message[], options: SendOptions): Promise<LLMResponse> {
    const requestId = `responses-${Date.now()}-${Math.random().toString(ID_GENERATION.RANDOM_STRING_RADIX).substring(ID_GENERATION.RANDOM_STRING_SUBSTRING_START, ID_GENERATION.RANDOM_STRING_SUBSTRING_START + ID_GENERATION.RANDOM_STRING_LENGTH_LONG)}`;
    let prepared = this.prepareInput(messages, options.providerState);
    let payload = this.payload(prepared, options);
    let requestContainsImages = this._supportsImages !== false
      && messages.some(message => (message.images?.length ?? 0) > 0);
    if (this._supportsImages === false) imageInputUnavailable(messages, this.modelName, options, this.activityStream);
    let usedImageFallback = false;
    return runWithRetries<LLMResponse>({
      signal: options.signal,
      maxFailures: options.retryPolicy === 'foreground' ? RETRY_CONFIG.MAX_CONSECUTIVE_FAILURES : 3,
      maxTotalMs: RETRY_CONFIG.MAX_TOTAL_REQUEST_TIME,
      onInterrupted: () => ({ role: 'assistant', content: '', interrupted: true }),
      onError: (error) => { throw new ModelRequestError(error, this._endpoint); },
      onRetry: (label, delayMs, attempt) => {
        emitModelRetryActivity(options.activityStream ?? this.activityStream, {
          requestId,
          label,
          delayMs,
          attempt,
          parentId: options.parentId,
        });
      },
      attempt: async () => {
        const execute = async (): Promise<LLMResponse> => {
          const response = options.stream
            ? await this.streamResponse(payload, options)
            : await this.client.responses.create(payload as any, { signal: options.signal });
          // A terminal response.failed can arrive over an otherwise successful stream.
          if (response.status === 'failed') {
            throw Object.assign(new Error(response.error?.message || 'The model request failed.'), { error: response.error });
          }
          const result = this.toResult(response as any, prepared);
          emitModelUsage(options.activityStream ?? this.activityStream, requestId, options.parentId,
            this.providerId, this.modelName, result.usage);
          return result;
        };

        try {
          return await execute();
        } catch (error) {
          if (usedImageFallback || !isImageInputRejection(error, requestContainsImages)) throw error;
          imageInputUnavailable(messages, this.modelName, options, this.activityStream, true);
          this._supportsImages = false;
          usedImageFallback = true;
          prepared = this.prepareInput(messages, options.providerState);
          payload = this.payload(prepared, options);
          requestContainsImages = false;
          return execute();
        }
      },
    });
  }

  override previewRequest(messages: readonly Message[], options: SendOptions): ModelRequestPreview {
    const prepared = this.prepareInput(messages, options.providerState);
    return {
      provider: 'openai-responses',
      url: `${apiBase(this._endpoint)}/responses`,
      payload: this.payload(prepared, options),
    };
  }

  override async countInput(messages: readonly Message[], options: SendOptions): Promise<number | null> {
    const prepared = this.prepareInput(messages, options.providerState);
    const payload = this.payload(prepared, { ...options, stream: false }, true);
    const { stream: _stream, store: _store, context_management: _context, max_output_tokens: _max, ...countable } = payload as any;
    const response = await this.runAuxiliary(
      () => this.client.responses.inputTokens.count(countable, { signal: options.signal }),
      options.signal,
    );
    return response.input_tokens;
  }

  override async compactProviderState(
    messages: readonly Message[],
    options: SendOptions,
  ): Promise<ProviderCheckpointState | null> {
    const prepared = this.prepareInput(messages, options.providerState);
    const tools = this.tools(options.functions);
    const compacted = await this.runAuxiliary(() => this.client.responses.compact({
        model: this._modelName,
        input: prepared.input as any,
        ...(prepared.instructions ? { instructions: prepared.instructions } : {}),
        ...(tools.length ? { tools: tools as any } : {}),
      } as any, { signal: options.signal }), options.signal);

    return {
      kind: 'openai-responses',
      provider: 'openai-responses',
      model: this._modelName,
      // Standalone compact output is the canonical next window; never prune it.
      items: structuredClone((compacted.output ?? []).map(replayItem)),
      coveredMessageIds: prepared.coveredMessageIds,
      ...(prepared.pendingAssistant ? { pendingAssistant: prepared.pendingAssistant } : {}),
    };
  }

  private runAuxiliary<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return runWithRetries<T>({
      attempt,
      signal,
      maxFailures: 3,
      maxTotalMs: 30 * 60 * 1000,
      onInterrupted: () => {
        const error = new Error('Request aborted');
        error.name = 'AbortError';
        throw error;
      },
      onError: (error) => { throw error; },
    });
  }

  private payload(prepared: PreparedInput, options: SendOptions, counting = false): Record<string, unknown> {
    const tools = this.tools(options.functions);
    const reasoningModel = RESPONSES_REASONING_MODEL.test(this._modelName);
    const outputReserve = Math.min(this._maxTokens, Math.max(2048, Math.floor(this.contextWindow * 0.12)));
    const safetyReserve = Math.max(512, Math.floor(this.contextWindow * 0.05));
    const compactThreshold = Math.max(1, Math.min(
      Math.floor(this.contextWindow * 0.8),
      this.contextWindow - outputReserve - safetyReserve,
    ));
    return {
      model: this._modelName,
      ...requestInput(this._modelName, prepared, counting),
      store: false,
      stream: Boolean(options.stream),
      max_output_tokens: options.dynamicMaxTokens ?? this._maxTokens,
      context_management: [{ type: 'compaction', compact_threshold: compactThreshold }],
      ...(reasoningModel ? { include: ['reasoning.encrypted_content'] } : {}),
      ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
      ...(options.responseSchema ? {
        text: {
          format: {
            type: 'json_schema',
            name: options.responseSchema.name,
            strict: true,
            schema: options.responseSchema.schema,
          },
        },
      } : {}),
      ...(reasoningModel && (options.reasoningEffort ?? this._reasoningEffort) ? {
        reasoning: { effort: clampEffort(options.reasoningEffort ?? this._reasoningEffort, 'xhigh'), context: 'all_turns' },
      } : {}),
      // Reasoning models reject temperature. Conventional models receive it
      // only when explicitly configured, preserving the provider default.
      ...(reasoningModel || options.temperature === undefined && this._temperature === undefined
        ? {}
        : { temperature: options.temperature ?? this._temperature }),
    };
  }

  private tools(functions?: readonly FunctionDefinition[]): any[] {
    return (functions ?? []).map(tool => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }));
  }

  private prepareInput(
    messages: readonly Message[],
    providerState?: ProviderCheckpointState,
  ): PreparedInput {
    // An ephemeral tool result is answered in the stream by its receipt (the
    // same message Ally keeps after the request); its payload and images ride
    // once as request-only input.
    messages = prepareMessageImages(messages.flatMap(message => {
      const payload = ephemeralToolPayload(message);
      const receipt = payload ? persistentMessage(message) : null;
      return payload && receipt ? [receipt, payload] : [message];
    }), this._supportsImages);
    const state = providerState?.kind === 'openai-responses'
      ? providerState
      : { kind: 'openai-responses' as const, items: [], coveredMessageIds: [] };
    // Only IDs in the current active window are needed for de-duplication. The
    // provider items already contain older history, so retaining every historic
    // message ID would grow state without bound.
    const activeIds = new Set(messages.map(message => message.id).filter((id): id is string => Boolean(id)));
    const covered = new Set(state.coveredMessageIds.filter(id => activeIds.has(id)));
    let pending = state.pendingAssistant;
    const persistentInput: any[] = [];
    const ephemeralInput: any[] = [];
    const instructions: string[] = [];
    // Each call is answered once: a later stand-in for an answered call (a
    // receipt that replaced its ephemeral result, a synthesized interruption)
    // is not re-sent.
    const answered = new Set<string>(state.items
      .filter((item: any) => item?.type === 'function_call_output' && typeof item.call_id === 'string')
      .map((item: any) => item.call_id as string));

    for (const message of messages) {
      if (message.role === 'system' && !message.metadata?.ephemeral) {
        if (message.content.trim()) instructions.push(message.content);
        continue;
      }
      if (message.id && covered.has(message.id)) continue;
      if (pending && assistantMatches(message, pending)) {
        if (message.id) covered.add(message.id);
        pending = undefined;
        continue;
      }
      if (message.role === 'tool') {
        if (message.id) covered.add(message.id);
        if (!message.tool_call_id || answered.has(message.tool_call_id)) continue;
        answered.add(message.tool_call_id);
        persistentInput.push(...this.messageItems(message));
        continue;
      }
      const items = this.messageItems(message);
      if (message.metadata?.ephemeral || message.metadata?.uncachedTail) {
        ephemeralInput.push(...items);
      } else {
        persistentInput.push(...items);
        if (message.id) covered.add(message.id);
      }
    }

    const baseItems = state.items.map(replayItem);
    return {
      input: [...baseItems, ...persistentInput, ...ephemeralInput],
      baseItems,
      persistentInput,
      coveredMessageIds: [...covered],
      ...(pending ? { pendingAssistant: pending } : {}),
      ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}),
    };
  }

  private messageItems(message: Message): any[] {
    if (message.role === 'tool') {
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' }];
    }
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const items = message.tool_calls.map(call => this.functionCallItem(call));
      if (message.content.trim()) {
        items.unshift({ type: 'message', role: 'assistant', content: message.content });
      }
      return items;
    }
    if (message.role === 'user' && message.images?.length) {
      return [{
        type: 'message',
        role: 'user',
        content: [
          ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
          ...message.images.map(image => ({
            type: 'input_image',
            image_url: image.startsWith('data:') ? image : `data:image/png;base64,${image}`,
          })),
        ],
      }];
    }
    return [{
      type: 'message',
      role: message.role === 'system' ? 'user' : message.role,
      content: message.content ?? '',
    }];
  }

  private functionCallItem(call: ToolCall): any {
    return {
      type: 'function_call',
      call_id: call.id,
      name: call.function.name,
      arguments: JSON.stringify(parseToolCallArguments(call.function.arguments as any)),
    };
  }

  private async streamResponse(payload: Record<string, unknown>, options: SendOptions): Promise<any> {
    const stream = this.client.responses.stream(payload as any, { signal: options.signal });
    const activity: ActivityStream | undefined = options.activityStream ?? this.activityStream;
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') {
        activity?.emit({
          id: `openai-text-${Date.now()}`,
          type: ActivityEventType.ASSISTANT_CHUNK,
          timestamp: Date.now(),
          parentId: options.parentId,
          data: { chunk: event.delta },
        });
      } else if (event.type === 'response.reasoning_summary_text.delta' && !options.suppressThinking) {
        activity?.emit({
          id: `openai-reasoning-${Date.now()}`,
          type: ActivityEventType.THOUGHT_CHUNK,
          timestamp: Date.now(),
          parentId: options.parentId,
          data: { chunk: event.delta, thinking: true },
        });
      }
    }
    return { ...(await stream.finalResponse()), __streamed: true };
  }

  private toResult(response: any, prepared: PreparedInput): LLMResponse {
    const output = Array.isArray(response.output) ? response.output.map(replayItem) : [];
    const toolCalls = output
      .filter((item: any) => item?.type === 'function_call')
      .map((item: any) => ({
        id: item.call_id,
        type: 'function' as const,
        function: {
          name: item.name,
          arguments: parseToolCallArguments(item.arguments),
        },
      }));
    const reasoning = output
      .filter((item: any) => item?.type === 'reasoning')
      .flatMap((item: any) => item.summary ?? [])
      .map((part: any) => part.text ?? '')
      .filter(Boolean)
      .join('\n');
    // Persist the canonical replay stream without per-request ephemeral input.
    let items = [...prepared.baseItems, ...prepared.persistentInput, ...output];
    const lastCompaction = items.map((item: any) => item?.type).lastIndexOf('compaction');
    if (lastCompaction >= 0) items = items.slice(lastCompaction);

    const content = response.output_text ?? '';
    const incompleteReason = response.incomplete_details?.reason;
    const usage = {
      ...cacheTokens(response.usage?.input_tokens_details),
      promptTokens: response.usage?.input_tokens,
      completionTokens: response.usage?.output_tokens,
    };
    return {
      role: 'assistant',
      content,
      ...(response.status === 'incomplete' && typeof incompleteReason === 'string'
        ? { finishReason: incompleteReason === 'max_output_tokens' ? 'length' : incompleteReason }
        : {}),
      ...(response.__streamed ? {
        _content_was_streamed: true,
        _should_replace_streaming: true,
      } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      ...(reasoning ? { thinking: reasoning } : {}),
      usage: { ...usage, ...openAICost(this.modelName, usage, response.service_tier) },
      providerState: {
        kind: 'openai-responses',
        provider: 'openai-responses',
        model: this._modelName,
        items: structuredClone(items),
        coveredMessageIds: prepared.coveredMessageIds,
        pendingAssistant: { content, toolCallIds: toolCalls.map((call: any) => call.id) },
      },
      nativeCompaction: lastCompaction >= 0,
    };
  }
}
