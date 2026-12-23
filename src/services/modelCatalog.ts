/** What the saved connections serve. The one source for listing, matching and locating models. */
import { connections, type Connection, type ConnectionConfig, type Target } from '../config/modelConnections.js';
import { connectionReport, listProviderModels, type ProviderDiscovery, type ProviderModel } from '../llm/ProviderAdapter.js';

const DISCOVERY_TIMEOUT_MS = 5000;

export interface Discovery extends ProviderDiscovery {
  entry: Connection;
}

export interface CatalogModel extends Target {
  info: ProviderModel;
}

export function enabledConnections(config: ConnectionConfig): Connection[] {
  return connections(config).filter(entry => !entry.disabled);
}

/** Failures are reported per connection, so one unreachable server never hides the others. */
export async function discover(
  config: ConnectionConfig,
  signal?: AbortSignal,
  timeout = DISCOVERY_TIMEOUT_MS
): Promise<Discovery[]> {
  return Promise.all(enabledConnections(config).map(entry => discoverConnection(entry, signal, timeout)));
}

export async function discoverConnection(
  entry: Connection,
  signal?: AbortSignal,
  timeout = DISCOVERY_TIMEOUT_MS
): Promise<Discovery> {
  return { entry, ...(await listProviderModels(entry, timeout, signal)) };
}

export function groupModels(results: Discovery[]) {
  const groups = new Map<string, string[]>();
  for (const { entry, models } of results)
    for (const { name } of models) {
      const names = groups.get(name) ?? [];
      if (!names.includes(entry.name)) names.push(entry.name);
      groups.set(name, names);
    }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

/** Why a connection could not say which models it has, with the address that was asked. */
export const problemOf = (result: Discovery): string | undefined =>
  result.error && connectionReport(result.entry.endpoint, result);

/** Why a model may not be there. A server that never lists its models leaves no doubt. */
export function doubtAbout(result: Discovery, model: string): string | undefined {
  if (result.error) return `${problemOf(result)}.`;
  if (!result.supported || result.models.some(({ name }) => name === model)) return undefined;
  return `${result.entry.endpoint} does not list a model with this name.`;
}

export function catalogModels(results: Discovery[]): CatalogModel[] {
  return results.flatMap(({ entry, models }) =>
    models.map(info => ({ connection: entry.name, model: info.name, info })));
}

/**
 * The best matches for a loosely written name, such as "qwen4" or "opus 5.6".
 * For suggestions only: which model runs is always decided by an exact ID.
 */
export function matchModels(models: CatalogModel[], query: string): CatalogModel[] {
  const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const wanted = compact(query);
  const terms = query.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  if (!terms.length) return [];
  const score = ({ model }: CatalogModel) => {
    if (compact(model).includes(wanted)) return terms.length + 1;
    const name = model.toLowerCase();
    return terms.filter(term => name.includes(term)).length;
  };
  const scored = models.map(model => ({ model, score: score(model) }));
  const best = scored.reduce((max, entry) => Math.max(max, entry.score), 0);
  return best ? scored.filter(entry => entry.score === best).map(entry => entry.model) : [];
}
