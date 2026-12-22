/**
 * Resolve a model chosen for one delegated task.
 *
 * The choice is checked against the saved connections before any agent starts.
 * Only an exact ID runs: a loose or mistyped name fails with the closest IDs
 * and where they are served, instead of running on another model.
 */
import { selection, settings, type Connection } from '../config/modelConnections.js';
import { getModelProvider } from '../config/providers.js';
import { probeModelCapabilities, type ProviderModel } from '../llm/ProviderAdapter.js';
import type { Config } from '../types/index.js';
import {
  catalogModels, discoverConnection, enabledConnections, matchModels, type Discovery,
} from './modelCatalog.js';

const MAX_SUGGESTIONS = 30;

export interface DelegateModelRequest {
  model: string;
  /** Saved connection name; when omitted, the connection serving the model is found. */
  connection?: string;
}

export interface DelegateModel {
  /** Application config routed to the chosen model, without failover. */
  config: Config;
  /** Name of the saved connection serving the model. */
  connection: string;
  /** Undefined when the provider does not say. */
  supportsImages?: boolean;
}

export async function resolveDelegateModel(
  config: Config,
  request: DelegateModelRequest,
  signal?: AbortSignal,
): Promise<DelegateModel> {
  const { entry, found } = await locate(config, request, signal);
  const capabilities = await capabilitiesOf(entry, request.model, found);
  signal?.throwIfAborted();
  if (capabilities?.tools === 'unsupported')
    throw new Error(`Model ${request.model} on ${entry.name} does not support tools.`);

  return {
    connection: entry.name,
    config: {
      ...config,
      ...selection(config, 'ally', { connection: entry.name, model: request.model }, []),
      context_size: Math.min(config.context_size, found?.contextWindow ?? Infinity),
    },
    ...(capabilities && capabilities.images !== 'unknown'
      ? { supportsImages: capabilities.images === 'supported' } : {}),
  };
}

/**
 * A named connection is binding. Otherwise the primary wins, then the only
 * other connection listing the model. An unreachable primary is an error, not
 * a reason to send the task to a different provider.
 */
async function locate(
  config: Config,
  { model, connection }: DelegateModelRequest,
  signal?: AbortSignal,
): Promise<{ entry: Connection; found?: ProviderModel }> {
  const enabled = enabledConnections(config);
  const name = connection ?? settings(config).primary;
  const entry = enabled.find(candidate => candidate.name === name);
  if (!entry)
    throw new Error(`Unknown or disabled connection: ${name}. Available connections: ${enabled.map(c => c.name).join(', ')}`);

  const preferred = await discoverConnection(entry, signal);
  signal?.throwIfAborted();
  const found = serves(preferred, model);
  if (found) return { entry, found };
  // Servers without discovery accept an exact ID that cannot be checked here.
  if (connection && !preferred.supported) return { entry };

  const others = await Promise.all(
    enabled.filter(candidate => candidate !== entry).map(candidate => discoverConnection(candidate, signal)));
  signal?.throwIfAborted();
  const matches = others.filter(report => serves(report, model));
  if (!connection && !preferred.error) {
    if (matches.length === 1) return { entry: matches[0]!.entry, found: serves(matches[0]!, model) };
    if (matches.length > 1)
      throw new Error(`Model ${model} is available on ${matches.map(m => m.entry.name).join(', ')}. Set connection to choose one.`);
    if (!preferred.supported) return { entry };
  }
  throw new Error(notFoundMessage(model, preferred, others));
}

function serves(report: Discovery, model: string): ProviderModel | undefined {
  return report.models.find(candidate => candidate.name === model);
}

/** Only Ollama needs a separate probe; other providers report what they know in discovery. */
async function capabilitiesOf(entry: Connection, model: string, found?: ProviderModel) {
  if (found?.capabilities || getModelProvider(entry.provider).transport !== 'ollama') return found?.capabilities;
  return probeModelCapabilities(entry, model);
}

function notFoundMessage(model: string, preferred: Discovery, others: Discovery[]): string {
  const name = preferred.entry.name;
  const models = catalogModels([preferred, ...others]);
  const closest = matchModels(models, model);
  const listed = closest.length ? closest : models;
  const shown = listed.slice(0, MAX_SUGGESTIONS).map(entry => `${entry.model} (${entry.connection})`).join(', ') || 'none';
  const more = listed.length > MAX_SUGGESTIONS ? ` and ${listed.length - MAX_SUGGESTIONS} more` : '';
  const unlisted = others.filter(report => report.error || !report.supported)
    .map(report => `${report.entry.name} (${report.error ?? 'no model list'})`);
  return (preferred.error ? `Could not list models on ${name}: ${preferred.error}.` : `Model not found on ${name}: ${model}.`)
    + ` ${closest.length ? 'Closest models' : 'Available models'}, with their connection: ${shown}${more}.`
    + (unlisted.length ? ` Not checked: ${unlisted.join(', ')}.` : '');
}
