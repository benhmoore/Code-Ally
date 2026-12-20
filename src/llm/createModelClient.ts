import { modelEffort, route, type Slot } from '../config/modelConnections.js';
/**
 * Factory for ModelClient instances. This is the single place that maps a
 * provider setting to a transport behind a stable client reference. Call sites
 * never hardcode a backend; providers reuse protocols through the registry.
 */

import { ModelClient, ModelClientConfig, SamplingParams } from './ModelClient.js';
import type { Config } from '../types/index.js';
import { ModelCapabilitiesIndex } from '../services/ModelCapabilitiesIndex.js';
import { getModelProvider } from '../config/providers.js';
import { ConfigurableModelClient } from './ConfigurableModelClient.js';

/**
 * Collect the explicitly-configured sampling overrides from a Config. Returns
 * undefined when none are set, so the backend's model-tuned defaults are kept.
 */
export function samplingFromConfig(
  config: Pick<Config, 'top_p' | 'top_k' | 'min_p' | 'repeat_penalty' | 'stop'>
): SamplingParams | undefined {
  const s: SamplingParams = {};
  if (config.top_p !== undefined) s.top_p = config.top_p;
  if (config.top_k !== undefined) s.top_k = config.top_k;
  if (config.min_p !== undefined) s.min_p = config.min_p;
  if (config.repeat_penalty !== undefined) s.repeat_penalty = config.repeat_penalty;
  if (config.stop !== undefined && config.stop.length > 0) s.stop = config.stop;
  return Object.keys(s).length > 0 ? s : undefined;
}

/** Per-request overrides applied on top of the global Config. */
export interface CreateModelClientOptions {
  config: Config;
  slot?: Slot;
  /** Model name override (defaults to config.model). Pass null/'' for unset. */
  modelName?: string | null;
  reasoningEffort?: string;
  temperature?: number;
  maxTokens?: number;
  contextSize?: number;
  keepAlive?: number;
  activityStream?: any;
}

/**
 * Build the provider-agnostic ModelClientConfig from a Config + overrides.
 * Exposed for clients that are constructed directly (e.g. existing tests).
 */
export function toModelClientConfig(opts: CreateModelClientOptions): ModelClientConfig {
  const { config } = opts;
  return {
    endpoint: config.endpoint,
    modelName: opts.modelName !== undefined ? opts.modelName : config.model,
    temperature: opts.temperature ?? config.temperature,
    contextSize: opts.contextSize ?? config.context_size,
    maxTokens: opts.maxTokens ?? config.max_tokens,
    reasoningEffort: opts.reasoningEffort ?? config.reasoning_effort,
    keepAlive: opts.keepAlive,
    sampling: samplingFromConfig(config),
    apiKey: config.api_key ?? undefined,
    activityStream: opts.activityStream,
  };
}

/**
 * Create the appropriate ModelClient for the configured provider. Dynamic
 * imports defer transport loading until initialization, avoiding the circular
 * imports that direct construction has historically hit. All transports are
 * then available for synchronous live configuration changes.
 */
export async function createModelClient(opts: CreateModelClientOptions): Promise<ModelClient> {
  const resolved = route(opts.config, opts.slot ?? 'ally');
  const clientConfig = toModelClientConfig({ ...opts, config: { ...opts.config, ...resolved.preferred },
    modelName: opts.modelName === undefined ? resolved.model : opts.modelName });
  // The remembered effort for this exact model beats the global setting; an
  // explicit option still beats both.
  if (opts.reasoningEffort === undefined)
    clientConfig.reasoningEffort = clientConfig.modelName
      ? modelEffort(opts.config, { connection: resolved.preferred.name, model: clientConfig.modelName })
      : opts.config.reasoning_effort;
  const provider = resolved.preferred.provider;

  // Ollama capability probes are cached by model and endpoint. Carry that
  // model-specific fact into the request boundary; provider type alone cannot
  // tell us whether a particular model accepts images.
  if (getModelProvider(provider).transport === 'ollama' && clientConfig.modelName) {
    const capabilities = ModelCapabilitiesIndex.getInstance();
    await capabilities.load();
    clientConfig.supportsImages = capabilities.getCapabilities(
      clientConfig.modelName,
      clientConfig.endpoint,
    )?.supportsImages;
  }

  const [{ OllamaClient }, { OpenAICompatClient }, { OpenAIResponsesClient }, { AnthropicClient }] = await Promise.all([
    import('./OllamaClient.js'), import('./OpenAICompatClient.js'), import('./OpenAIResponsesClient.js'),
    import('./AnthropicClient.js'),
  ]);
  const transports = {
    ollama: OllamaClient,
    'openai-compat': OpenAICompatClient,
    'openai-responses': OpenAIResponsesClient,
    anthropic: AnthropicClient,
  };
  const client = new ConfigurableModelClient(provider, clientConfig, (selected, settings) => {
    const Transport = transports[getModelProvider(selected).transport];
    return new Transport(settings);
  });
  if (clientConfig.modelName === resolved.model) client.setRoute(resolved);
  return client;
}
