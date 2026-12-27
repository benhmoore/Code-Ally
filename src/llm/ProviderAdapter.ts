import type { Config } from '../types/index.js';
import Anthropic from '@anthropic-ai/sdk';
import { testModelCapabilities } from './ModelValidation.js';
import { apiBase, openAIClient } from './openAIClient.js';
import { getModelProvider, isOpenAIEndpoint } from '../config/providers.js';
import { defaultOfferedEfforts, RESPONSES_REASONING_MODEL } from '../config/reasoningEffort.js';
import { connectionProblem, NO_ANSWER } from '../utils/errorUtils.js';
import { resolveModelProfile } from './modelProfile.js';

export interface ProviderModel {
  name: string;
  size?: number;
  modified?: string;
  capabilities?: ModelCapabilities;
  contextWindow?: number;
  /** Provider-reported maximum output tokens, when discovery exposes it. */
  maxOutputTokens?: number;
  /**
   * Reasoning effort levels the model accepts, lowest first, when discovery
   * can tell. Undefined means unknown (the UI offers the provider's defaults).
   */
  reasoningEfforts?: string[];
}

export type CapabilityState = 'supported' | 'unsupported' | 'unknown';

export interface ModelCapabilities {
  tools: CapabilityState;
  images: CapabilityState;
  fromCache?: boolean;
}

export interface ProviderDiscovery {
  supported: boolean;
  models: ProviderModel[];
  error?: string;
  /** The error is what the server answered, not that it could not be reached. */
  reached?: boolean;
}

export interface ProviderValidation {
  connected: boolean;
  modelStatus: 'found' | 'missing' | 'unknown';
  models: ProviderModel[];
  discoverySupported: boolean;
  error?: string;
  reached?: boolean;
}

/** Why a server did not say which models it has. */
export const connectionReport = (endpoint: string, { error, reached }: Pick<ProviderDiscovery, 'error' | 'reached'>): string =>
  reached ? `${endpoint} ${error}` : `Could not reach ${endpoint}: ${error}`;

function provider(config: Pick<Config, 'provider'>) {
  return getModelProvider(config.provider).transport;
}

function headers(config: Pick<Config, 'api_key'>): Record<string, string> {
  return config.api_key
    ? { Accept: 'application/json', Authorization: `Bearer ${config.api_key}` }
    : { Accept: 'application/json' };
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function validModelName(name: string): boolean {
  return Boolean(name.trim()) && ![...name].some(char => char.charCodeAt(0) < 32);
}

/** Anthropic discovery through the official SDK: paginated, with capability facts. */
async function listAnthropicModels(
  config: Pick<Config, 'endpoint' | 'api_key'>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscovery> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    // The SDK appends /v1 itself. A missing api_key lets it use ANTHROPIC_API_KEY.
    const client = new Anthropic({
      baseURL: config.endpoint.replace(/\/+$/, '').replace(/\/v1$/, ''),
      ...(config.api_key ? { apiKey: config.api_key } : {}),
      maxRetries: 0,
      timeout: timeoutMs,
    });
    const models: ProviderModel[] = [];
    for await (const info of client.models.list(null, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })) {
      if (!validModelName(info.id)) continue;
      const caps = info.capabilities;
      const efforts = caps?.effort?.supported
        ? EFFORT_LEVELS.filter(level => caps.effort[level]?.supported)
        : [];
      models.push({
        name: info.id,
        ...(caps ? { capabilities: {
          tools: 'supported' as const,
          images: caps.image_input?.supported ? 'supported' as const : 'unsupported' as const,
        } } : {}),
        ...(typeof info.max_input_tokens === 'number' ? { contextWindow: info.max_input_tokens } : {}),
        ...(typeof info.max_tokens === 'number' ? { maxOutputTokens: info.max_tokens } : {}),
        ...(efforts.length ? { reasoningEfforts: efforts } : {}),
      });
    }
    return { supported: true, models };
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (!status) return { supported: true, models: [], error: timeout.aborted ? NO_ANSWER : connectionProblem(error) };
    return { supported: true, models: [], reached: true, error: status === 401
      ? 'refused the API key (HTTP 401). Enter one, or set ANTHROPIC_API_KEY'
      : `answered with HTTP ${status}` + (error instanceof Error && error.message ? `: ${error.message}` : '') };
  }
}

async function listOpenAIModels(
  config: Pick<Config, 'endpoint' | 'api_key'>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscovery> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const client = openAIClient(config.endpoint, config.api_key, timeoutMs);
    const models: ProviderModel[] = [];
    for await (const model of client.models.list({ signal: signal ? AbortSignal.any([signal, timeout]) : timeout })) {
      if (typeof model.id === 'string' && validModelName(model.id)) models.push({ name: model.id });
    }
    return { supported: true, models };
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (!status) return { supported: true, models: [], error: timeout.aborted ? NO_ANSWER : connectionProblem(error) };
    return { supported: true, models: [], reached: true, error: status === 401
      ? 'refused the API key (HTTP 401). Enter one, or set OPENAI_API_KEY'
      : `answered with HTTP ${status}` };
  }
}

export async function listProviderModels(
  config: Pick<Config, 'provider' | 'endpoint' | 'api_key'>,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<ProviderDiscovery> {
  const kind = provider(config);
  if (kind === 'anthropic') return listAnthropicModels(config, timeoutMs, signal);
  // Custom servers may advertise additional capabilities in the generic model list.
  if (kind === 'openai-responses' && isOpenAIEndpoint(config.endpoint))
    return listOpenAIModels(config, timeoutMs, signal);
  const url = kind === 'ollama' ? `${config.endpoint.replace(/\/+$/, '')}/api/tags` : `${apiBase(config.endpoint)}/models`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: headers(config),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      if (kind === 'openai-compat' && [404, 405, 501].includes(response.status)) {
        return { supported: false, models: [] };
      }
      return { supported: true, models: [], reached: true, error: [401, 403].includes(response.status)
        ? `refused the API key (HTTP ${response.status})` : `answered with HTTP ${response.status}` };
    }

    const data = await response.json() as any;
    const rawModels = kind === 'ollama' ? data.models : data.data;
    if (!Array.isArray(rawModels)) {
      return { supported: true, models: [], reached: true, error: 'did not answer with a list of models' };
    }
    return {
      supported: true,
      models: rawModels
        .map((model: any): ProviderModel => ({
          name: String((kind === 'ollama' ? model.name : model.id) ?? ''),
          size: typeof model.size === 'number' ? model.size : undefined,
          modified: typeof model.modified_at === 'string' ? model.modified_at : undefined,
          ...(Array.isArray(model.capabilities) ? { capabilities: {
            tools: model.capabilities.includes('tools') ? 'supported' : 'unsupported',
            images: model.capabilities.includes('vision') || model.capabilities.includes('images') ? 'supported' : 'unsupported',
          } } : {}),
          ...(typeof model.context_window === 'number' ? { contextWindow: model.context_window } : {}),
        }))
        .filter((model: ProviderModel) => model.name.trim() && ![...model.name].some(char => char.charCodeAt(0) < 32)),
    };
  } catch (error) {
    return { supported: true, models: [], error: connectionProblem(error) };
  }
}

export async function validateProvider(
  config: Pick<Config, 'provider' | 'endpoint' | 'api_key' | 'model'>,
  signal?: AbortSignal,
): Promise<ProviderValidation> {
  const discovery = await listProviderModels(config, 5000, signal);
  if (discovery.error) {
    return {
      connected: false,
      modelStatus: 'unknown',
      models: [],
      discoverySupported: discovery.supported,
      error: discovery.error,
      reached: discovery.reached,
    };
  }
  if (!discovery.supported) {
    return { connected: true, modelStatus: 'unknown', models: [], discoverySupported: false };
  }
  const found = discovery.models.some((model) => model.name === config.model);
  return {
    connected: true,
    modelStatus: found ? 'found' : 'missing',
    models: discovery.models,
    discoverySupported: true,
  };
}

export async function probeModelCapabilities(
  config: Pick<Config, 'provider' | 'endpoint'> & Partial<Pick<Config, 'api_key'>>,
  modelName: string,
  signal?: AbortSignal,
): Promise<ModelCapabilities> {
  if (provider(config) !== 'ollama') {
    const discovery = await listProviderModels({ ...config, api_key: config.api_key ?? null }, undefined, signal);
    return discovery.models.find(model => model.name === modelName)?.capabilities
      ?? { tools: 'unknown', images: 'unknown' };
  }
  const capabilities = await testModelCapabilities(config.endpoint, modelName, config.api_key, signal);
  return {
    tools: capabilities.supportsTools ? 'supported' : 'unsupported',
    images: capabilities.supportsImages ? 'supported' : 'unsupported',
    fromCache: capabilities.fromCache,
  };
}

/**
 * Reasoning effort levels worth offering for a model, lowest first; empty when
 * the model has no effort control. Discovery wins when it reported levels.
 * Otherwise Ollama needs the `thinking` capability from /api/show and a model
 * whose template takes graded levels (boolean-only thinking has no effort), the
 * Responses API only applies effort to its reasoning models, and the other
 * protocols get their default list.
 */
export async function offeredEfforts(
  config: Pick<Config, 'provider' | 'endpoint'> & Partial<Pick<Config, 'api_key'>>,
  modelName: string,
  discovered?: Pick<ProviderModel, 'reasoningEfforts'>,
  signal?: AbortSignal,
): Promise<string[]> {
  if (discovered?.reasoningEfforts?.length) return [...discovered.reasoningEfforts];
  const kind = provider(config);
  if (kind === 'openai-responses') return RESPONSES_REASONING_MODEL.test(modelName) ? defaultOfferedEfforts(kind) : [];
  if (kind !== 'ollama') return defaultOfferedEfforts(kind);
  if (resolveModelProfile(modelName).reasoningControl?.valueKind !== 'level') return [];
  try {
    const response = await fetch(`${config.endpoint.replace(/\/+$/, '')}/api/show`, {
      method: 'POST',
      headers: { ...headers({ api_key: config.api_key ?? null }), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const { capabilities } = (await response.json()) as { capabilities?: unknown };
      if (Array.isArray(capabilities) && !capabilities.includes('thinking')) return [];
    }
  } catch {
    // An unreachable /api/show leaves the model profile as the best evidence.
  }
  return ['low', 'medium', 'high'];
}
