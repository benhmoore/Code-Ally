import type { Config } from '../types/index.js';
import { MODEL_DEFAULT_EFFORT } from './constants.js';
import { parseEndpoint } from './endpoint.js';
import { isEffortLevel } from './reasoningEffort.js';
import { getModelProvider, pinnedProviderLabels, providerPinsConversation, type ModelProvider } from './providers.js';

export interface Connection {
  name: string;
  provider: ModelProvider;
  endpoint: string;
  api_key: string | null;
  disabled?: boolean;
}

export interface Target {
  connection: string;
  model: string;
}

// The primary connection's settings live in the existing flat config fields.
// Keep a single copy, so setup, the settings file and CLI overrides have the same owner.
export interface Connections {
  primary: string;
  others: Connection[];
  service?: string;
  vision?: Target;
  allyFallbacks: Target[];
  serviceFallbacks: Target[];
}

export type ConnectionConfig = Pick<Config, 'provider' | 'endpoint' | 'api_key' | 'model_connections'> &
  Partial<Pick<Config, 'model_efforts' | 'reasoning_effort'>>;
export type Slot = 'ally' | 'service';
export type ModelRole = Slot | 'vision';

export function settings(config: ConnectionConfig): Connections {
  return config.model_connections ?? { primary: 'default', others: [], allyFallbacks: [], serviceFallbacks: [] };
}

export function connections(config: ConnectionConfig): Connection[] {
  const { primary, others } = settings(config);
  return [
    {
      name: primary,
      provider: config.provider ?? 'ollama',
      endpoint: config.endpoint,
      api_key: config.api_key ?? null,
    },
    ...others,
  ];
}

export function requireConnection(config: ConnectionConfig, name: string): Connection {
  const entry = connections(config).find(c => c.name === name);
  if (!entry || entry.disabled) throw new Error('Unknown or disabled connection: ' + name);
  return entry;
}

export function credentials({ provider, endpoint, api_key }: Connection) {
  return { provider, endpoint, api_key };
}

/** Why a connection cannot be taken away or lead elsewhere, in a few words, if it cannot. */
export function whyNot(config: ConnectionConfig, name: string, change: 'remove' | 'move'): string | undefined {
  const { primary, service, vision } = settings(config);
  // Images are sent only where someone agreed to, so that is chosen again.
  if (vision?.connection === name) return 'runs the vision model';
  if (change === 'move') return undefined;
  return primary === name ? 'runs the primary model' : service === name ? 'runs the background model' : undefined;
}

export type ModelEfforts = NonNullable<Config['model_efforts']>;

/**
 * Remembered efforts are nested connection -> model so neither key needs
 * escaping: model IDs may contain `/` and `:`. A stored "default" means the user
 * chose the model's own behaviour and overrides the global setting.
 */
export function validModelEfforts(value: unknown): value is ModelEfforts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every(
    models =>
      !!models &&
      typeof models === 'object' &&
      !Array.isArray(models) &&
      Object.values(models).every(effort => effort === MODEL_DEFAULT_EFFORT || isEffortLevel(effort))
  );
}

/**
 * The one place that decides which effort a model gets: its remembered choice,
 * otherwise the global `reasoning_effort`. Undefined means send no effort.
 */
export function modelEffort(
  config: Pick<Config, 'reasoning_effort' | 'model_efforts'>,
  target: Target
): string | undefined {
  const models = config.model_efforts && Object.hasOwn(config.model_efforts, target.connection)
    ? config.model_efforts[target.connection]
    : undefined;
  const saved = models && Object.hasOwn(models, target.model) ? models[target.model] : undefined;
  if (saved === undefined) return config.reasoning_effort;
  return saved === MODEL_DEFAULT_EFFORT ? undefined : saved;
}

/** Return `model_efforts` with one model's choice recorded. */
export function withModelEffort(config: Pick<Config, 'model_efforts'>, target: Target, effort: string): ModelEfforts {
  const all = config.model_efforts ?? {};
  const models = Object.hasOwn(all, target.connection) ? all[target.connection]! : {};
  return { ...all, [target.connection]: { ...models, [target.model]: effort } };
}

/** Effective effort for a slot's primary model, without validating its connection. */
export function slotEffort(config: Config, slot: Slot | 'ally'): string | undefined {
  const state = settings(config);
  const service = slot === 'service' && !!config.service_model;
  const model = service ? config.service_model : config.model;
  if (!model) return config.reasoning_effort;
  return modelEffort(config, { connection: service ? (state.service ?? state.primary) : state.primary, model });
}

export function route(config: Config, slot: Slot) {
  const state = settings(config);
  const service = slot === 'service' && !!config.service_model;
  const preferred = requireConnection(config, service ? (state.service ?? state.primary) : state.primary);
  const model = service ? config.service_model : config.model;
  const fallbacks = (service ? state.serviceFallbacks : state.allyFallbacks).map(t => ({
    ...requireConnection(config, t.connection),
    model: t.model,
    reasoningEffort: modelEffort(config, t),
  }));
  return { preferred, model, effort: slotEffort(config, slot), fallbacks };
}

export function selection(
  config: ConnectionConfig & Pick<Config, 'service_model'>,
  slot: Slot,
  target: Target,
  fallbacks: Target[],
  effort?: string
): Partial<Config> {
  const state = settings(config);
  const remembered: Partial<Config> = effort ? { model_efforts: withModelEffort(config, target, effort) } : {};
  const preferred = requireConnection(config, target.connection);
  if (![target, ...fallbacks].every(t => t.model.trim() && ![...t.model].some(char => char.charCodeAt(0) < 32)))
    throw new Error('Choose a valid model identifier.');
  const seen = new Set([preferred.name]);
  for (const t of fallbacks) {
    const backup = requireConnection(config, t.connection);
    if (seen.has(backup.name)) throw new Error('Choose each connection only once.');
    seen.add(backup.name);
    if (providerPinsConversation(preferred.provider) || providerPinsConversation(backup.provider))
      throw new Error(`${pinnedProviderLabels()} conversations must stay pinned to one connection.`);
  }
  if (slot === 'service')
    return {
      ...remembered,
      service_model: target.model,
      model_connections: { ...state, service: preferred.name, serviceFallbacks: fallbacks },
    };
  return {
    ...remembered,
    ...credentials(preferred),
    model: target.model,
    model_connections: {
      ...state,
      primary: preferred.name,
      others: connections(config).filter(c => c.name !== preferred.name),
      service: config.service_model ? (state.service ?? state.primary) : undefined,
      allyFallbacks: fallbacks,
    },
  };
}

const ROUTE_KEYS = [
  'provider', 'endpoint', 'api_key', 'model', 'service_model', 'model_connections', 'context_size',
] as const satisfies readonly (keyof Config)[];

/** Drop the settings that select a model, for an agent pinned to its own. */
export function withoutRoute(updates: Partial<Config>): Partial<Config> {
  const rest = { ...updates };
  for (const key of ROUTE_KEYS) delete rest[key];
  return rest;
}

export function validName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name);
}

export function validConnections(state: Connections): boolean {
  try {
    if (!validName(state.primary) || !Array.isArray(state.others)) return false;
    const names = new Set([state.primary]);
    const enabled = new Set([state.primary]);
    for (const c of state.others) {
      if (!validName(c.name) || names.has(c.name) || !c.provider || !getModelProvider(c.provider)) return false;
      if (parseEndpoint(c.endpoint) === undefined) return false;
      if (c.api_key !== null && typeof c.api_key !== 'string') return false;
      if (c.disabled !== undefined && typeof c.disabled !== 'boolean') return false;
      names.add(c.name);
      if (!c.disabled) enabled.add(c.name);
    }
    if (state.service !== undefined && !enabled.has(state.service)) return false;
    if (
      state.vision !== undefined &&
      (!enabled.has(state.vision.connection) ||
        typeof state.vision.model !== 'string' ||
        !state.vision.model.trim() ||
        [...state.vision.model].some(char => char.charCodeAt(0) < 32))
    )
      return false;
    const validList = (list: Target[], preferred: string) => {
      const seen = new Set([preferred]);
      if (!Array.isArray(list)) return false;
      for (const t of list) {
        if (seen.has(t.connection) || !enabled.has(t.connection) || typeof t.model !== 'string' || !t.model.trim())
          return false;
        seen.add(t.connection);
      }
      return true;
    };
    return (
      validList(state.allyFallbacks, state.primary) && validList(state.serviceFallbacks, state.service ?? state.primary)
    );
  } catch {
    return false;
  }
}

// Direct edits never carry approval for a previous destination or model.
export function reconcileRoutes(current: Config, updates: Partial<Config>): Partial<Config> {
  if ('model_connections' in updates) return updates;
  const changed = (key: keyof Config) => key in updates && updates[key] !== current[key];
  const destination = changed('provider') || changed('endpoint');
  if (destination && !('api_key' in updates)) updates = { ...updates, api_key: null };
  const state = current.model_connections;
  if (!state || !(destination || changed('model') || changed('service_model'))) return updates;
  const serviceChanged =
    changed('service_model') || (destination && (!state.service || state.service === state.primary));
  return {
    ...updates,
    model_connections: {
      ...state,
      vision: destination && state.vision?.connection === state.primary ? undefined : state.vision,
      service: changed('service_model') ? undefined : state.service,
      allyFallbacks: destination || changed('model') ? [] : state.allyFallbacks,
      serviceFallbacks: serviceChanged ? [] : state.serviceFallbacks,
    },
  };
}
