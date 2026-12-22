/**
 * Resolve a model chosen for one delegated task.
 *
 * The choice is checked against the connection before any agent starts, so a
 * mistyped name fails with the valid IDs instead of running on another model.
 */
import { connections, requireConnection, selection, settings, type Connection } from '../config/modelConnections.js';
import { getModelProvider } from '../config/providers.js';
import { listProviderModels, probeModelCapabilities, type ProviderModel } from '../llm/ProviderAdapter.js';
import type { Config } from '../types/index.js';

const MAX_SUGGESTIONS = 30;
const DISCOVERY_TIMEOUT_MS = 5000;

export interface DelegateModelRequest {
  model: string;
  /** Saved connection name; defaults to the primary connection. */
  connection?: string;
}

export interface DelegateModel {
  /** Application config routed to the chosen model, without failover. */
  config: Config;
  /** Undefined when the provider does not say. */
  supportsImages?: boolean;
}

export async function resolveDelegateModel(
  config: Config,
  request: DelegateModelRequest,
  signal?: AbortSignal,
): Promise<DelegateModel> {
  const enabled = connections(config).filter(entry => !entry.disabled).map(entry => entry.name);
  const name = request.connection ?? settings(config).primary;
  if (!enabled.includes(name))
    throw new Error(`Unknown or disabled connection: ${name}. Available connections: ${enabled.join(', ')}`);
  const entry = requireConnection(config, name);

  const discovery = await listProviderModels(entry, DISCOVERY_TIMEOUT_MS, signal);
  signal?.throwIfAborted();
  if (discovery.error) throw new Error(`Could not list models on ${name}: ${discovery.error}`);
  // Servers without discovery accept an exact ID that cannot be checked here.
  const found = discovery.models.find(model => model.name === request.model);
  if (discovery.supported && !found)
    throw new Error(unknownModelMessage(request.model, name, discovery.models, enabled));

  const capabilities = await capabilitiesOf(entry, request.model, found);
  signal?.throwIfAborted();
  if (capabilities?.tools === 'unsupported')
    throw new Error(`Model ${request.model} on ${name} does not support tools.`);

  return {
    config: {
      ...config,
      ...selection(config, 'ally', { connection: name, model: request.model }, []),
      context_size: Math.min(config.context_size, found?.contextWindow ?? Infinity),
    },
    ...(capabilities && capabilities.images !== 'unknown'
      ? { supportsImages: capabilities.images === 'supported' } : {}),
  };
}

/** Only Ollama needs a separate probe; other providers report what they know in discovery. */
async function capabilitiesOf(entry: Connection, model: string, found?: ProviderModel) {
  if (found?.capabilities || getModelProvider(entry.provider).transport !== 'ollama') return found?.capabilities;
  return probeModelCapabilities(entry, model);
}

function unknownModelMessage(model: string, connection: string, models: ProviderModel[], enabled: string[]): string {
  const terms = model.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const score = (name: string) => terms.filter(term => name.toLowerCase().includes(term)).length;
  const names = models.map(entry => entry.name).sort((a, b) => score(b) - score(a));
  const shown = names.slice(0, MAX_SUGGESTIONS).join(', ') || 'none';
  const more = names.length > MAX_SUGGESTIONS ? ` (${names.length - MAX_SUGGESTIONS} more)` : '';
  const others = enabled.filter(name => name !== connection);
  return `Model not found on ${connection}: ${model}. Available models: ${shown}${more}.`
    + (others.length ? ` Other connections: ${others.join(', ')}.` : '');
}
