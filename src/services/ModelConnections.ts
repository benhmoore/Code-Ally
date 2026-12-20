import { publicConfigPatch } from '../config/metadata.js';
import {
  connections,
  settings,
  validName,
  type Connection,
  type ConnectionConfig,
  type ModelRole,
  requireConnection,
  savedEffort,
  slotEffort,
  withModelEffort,
  type Target,
} from '../config/modelConnections.js';
import { effortLabel } from '../config/reasoningEffort.js';
import { listProviderModels, type ProviderModel } from '../llm/ProviderAdapter.js';
import { ActivityEventType, type Config } from '../types/index.js';
import { applyRuntimeConfigUpdates } from './RuntimeConfigSync.js';
import { createModelConfigCoordinator } from './createModelConfigCoordinator.js';
import type { ServiceRegistry } from './ServiceRegistry.js';

export interface Discovery {
  entry: Connection;
  models: ProviderModel[];
  supported: boolean;
  error?: string;
}

export async function discover(config: ConnectionConfig, signal?: AbortSignal, timeout = 5000): Promise<Discovery[]> {
  return Promise.all(
    connections(config)
      .filter(c => !c.disabled)
      .map(async entry => ({
        entry,
        ...(await listProviderModels(entry, timeout, signal)),
      }))
  );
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

export function notifySelection(registry: ServiceRegistry, patch: Partial<Config>) {
  const data = publicConfigPatch(patch);
  registry.get('activity_stream')?.emit({
    id: 'config_updated_' + Date.now(),
    type: ActivityEventType.CONFIG_UPDATED,
    timestamp: Date.now(),
    data,
  });
}

/** The model a role currently routes to, without validating its connection. */
export function currentTarget(config: ConnectionConfig & Pick<Config, 'model' | 'service_model'>, role: ModelRole): Target | undefined {
  const state = settings(config);
  if (role === 'vision') return state.vision;
  const service = role === 'service' && !!config.service_model;
  const model = service ? config.service_model : config.model;
  return model ? { connection: service ? (state.service ?? state.primary) : state.primary, model } : undefined;
}

/** Remember an effort ("default" for none) for the model a role currently uses. */
export async function setEffort(registry: ServiceRegistry, role: ModelRole, effort: string) {
  const manager = registry.getRequired('config_manager');
  const config = manager.getConfig();
  const target = currentTarget(config, role);
  if (!target) throw new Error('No model is selected for this role.');
  const updates: Partial<Config> = { model_efforts: withModelEffort(config, target, effort) };
  await manager.setValues(updates);
  applyRuntimeConfigUpdates(registry, updates);
  notifySelection(registry, updates);
  return 'Reasoning effort · ' + effortLabel(effort) + ' for ' + target.model + ' on ' + target.connection;
}

/** Current choice for a model: its remembered effort, else what the global setting gives it. */
export function currentEffort(config: Config, role: ModelRole): { saved?: string; effective?: string } {
  const target = currentTarget(config, role);
  return { saved: target && savedEffort(config, target), effective: role === 'vision' ? undefined : slotEffort(config, role) };
}

export async function setVision(registry: ServiceRegistry, target?: Target, effort?: string) {
  const manager = registry.getRequired('config_manager');
  if (manager.hasConnectionOverrides()) throw new Error('Restart without temporary connection overrides first.');
  const config = manager.getConfig();
  if (target) requireConnection(config, target.connection);
  const updates: Partial<Config> = {
    model_connections: { ...settings(config), vision: target },
    ...(target && effort ? { model_efforts: withModelEffort(config, target, effort) } : {}),
  };
  await manager.setValues(updates);
  applyRuntimeConfigUpdates(registry, updates);
  notifySelection(registry, updates);
  return target ? 'Vision model · ' + target.model + ' on ' + target.connection : 'Images now use the primary model.';
}

export async function choose(
  registry: ServiceRegistry,
  slot: ModelRole,
  target: Target,
  backups: Target[] = [],
  effort?: string
) {
  return (await chooseWithDetails(registry, slot, target, backups, effort)).message;
}

export async function chooseWithDetails(
  registry: ServiceRegistry,
  slot: ModelRole,
  target: Target,
  backups: Target[] = [],
  effort?: string
) {
  if (slot === 'vision') {
    if (backups.length) throw new Error('Choose one connection for images.');
    const message = await setVision(registry, target, effort);
    return { message, confirmation: message };
  }
  const outcome = await createModelConfigCoordinator(registry).switchModel(target.model, slot, undefined, {
    target,
    backups,
    effort,
  });
  if (outcome.configUpdate) notifySelection(registry, outcome.configUpdate);
  if (outcome.status !== 'switched') throw new Error(outcome.messages.join(' ') || 'Selection superseded.');
  return { message: outcome.messages.join(' '), confirmation: outcome.confirmation };
}

export async function followPrimary(registry: ServiceRegistry) {
  const manager = registry.getRequired('config_manager');
  await manager.setValue('service_model', null);
  const updates = { service_model: null, model_connections: manager.getConfig().model_connections };
  applyRuntimeConfigUpdates(registry, updates);
  notifySelection(registry, updates);
  return 'Background requests now follow the primary model.';
}

export async function saveConnection(registry: ServiceRegistry, original: string | undefined, next?: Connection) {
  const manager = registry.get('config_manager');
  if (!manager) throw new Error('Configuration unavailable.');
  if (manager.hasConnectionOverrides())
    throw new Error('Restart without connection overrides to edit saved endpoints.');
  const config = manager.getConfig();
  const state = settings(config);
  const all = connections(config);
  if (next && (!validName(next.name) || all.some(c => c.name !== original && c.name === next.name)))
    throw new Error('Choose a unique name using letters, digits, dots, underscores or hyphens.');
  if (original && !all.some(c => c.name === original)) throw new Error('Connection no longer exists.');
  const primary = original === state.primary;
  if (
    original &&
    (!next || next.disabled) &&
    (primary || state.service === original || state.vision?.connection === original)
  )
    throw new Error('Switch the model using this connection first.');
  const before = all.find(c => c.name === original);
  const moved = before && (before.endpoint !== next?.endpoint || before.provider !== next?.provider || next?.disabled);
  if (moved && state.vision?.connection === original)
    throw new Error('Switch the vision model before changing its endpoint.');
  const rename = (name: string) => (name === original && next ? next.name : name);
  const revise = (list: Target[]) =>
    list.filter(t => !moved || t.connection !== original).map(t => ({ ...t, connection: rename(t.connection) }));
  const updates: Partial<Config> = {
    model_connections: {
      primary: rename(state.primary),
      vision: state.vision && { ...state.vision, connection: rename(state.vision.connection) },
      others: [...state.others.filter(c => c.name !== original), ...(!primary && next ? [next] : [])],
      service: state.service && rename(state.service),
      allyFallbacks: primary && moved ? [] : revise(state.allyFallbacks),
      serviceFallbacks: moved && (state.service ?? state.primary) === original ? [] : revise(state.serviceFallbacks),
    },
  };
  const efforts = config.model_efforts;
  if (original && efforts && Object.hasOwn(efforts, original)) {
    // Remembered efforts follow a rename but not a different endpoint or provider.
    const { [original]: kept, ...rest } = efforts;
    updates.model_efforts = !next || moved ? rest : { ...rest, [next.name]: kept! };
  }
  if (primary && next) {
    Object.assign(updates, { provider: next.provider, endpoint: next.endpoint, api_key: next.api_key });
    const block =
      registry.get('agent')?.getModelIdentityChangeBlock(updates) ??
      registry.get('agent_pool')?.getModelIdentityChangeBlock(updates);
    if (block) throw new Error(block);
  }
  await manager.setValues(updates);
  applyRuntimeConfigUpdates(registry, updates);
  notifySelection(registry, updates);
  return next ? 'Saved ' + next.name : 'Removed ' + original;
}
