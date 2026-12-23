/** Where models run: the saved endpoints, and which of their models does each kind of work. */
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { validateConfigValue } from '@config/defaults.js';
import {
  connections, modelEffort, requireConnection, route, settings, validName,
  type Connection, type ModelRole, type Slot, type Target,
} from '@config/modelConnections.js';
import { MODEL_PROVIDERS, providerPinsConversation } from '@config/providers.js';
import { effortLabel } from '@config/reasoningEffort.js';
import { offeredEfforts } from '@llm/ProviderAdapter.js';
import { choose, currentTarget, followPrimary, saveConnection, setEffort, setVision } from '@services/ModelConnections.js';
import { discoverConnection, enabledConnections, groupModels, type Discovery } from '@services/modelCatalog.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { confirm } from '../pages/confirmation.js';
import type { Next, Page, PageSource, Row } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { question, type SurfaceContext } from './context.js';

export const ROLE_NAMES: Record<ModelRole, string> = { ally: 'Primary model', service: 'Background model', vision: 'Vision model' };

/** What the endpoints answered so far. A slow one never holds back the others. */
class Endpoints {
  readonly results = new Map<string, Discovery>();
  /** By connection and model. */
  private readonly efforts = new Map<string, string[] | undefined>();
  private readonly checks = new Map<string, symbol>();
  private readonly listeners = new Set<() => void>();
  private started = false;

  constructor(readonly registry: ServiceRegistry) {}

  get config() { return this.registry.getRequired('config_manager').getConfig(); }

  readonly subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  };

  /** Ask every enabled endpoint once per visit. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const entry of enabledConnections(this.config)) void this.check(entry);
  }

  async check(entry: Connection, signal?: AbortSignal): Promise<Discovery> {
    const check = Symbol(entry.name);
    this.checks.set(entry.name, check);
    const result = await discoverConnection(entry, signal);
    if (this.checks.get(entry.name) === check && !signal?.aborted) {
      this.results.set(entry.name, result);
      this.changed();
    }
    return result;
  }

  forget(name: string): void {
    this.checks.delete(name);
    this.results.delete(name);
  }

  /** The reasoning efforts of a model. Finding out can need its server. */
  async effortsOf(target: Target, signal?: AbortSignal): Promise<string[]> {
    const known = this.efforts.get(effortKey(target));
    if (known) return known;
    const found = this.results.get(target.connection)?.models.find(model => model.name === target.model);
    const efforts = await offeredEfforts(requireConnection(this.config, target.connection), target.model, found, signal);
    signal?.throwIfAborted();
    this.efforts.set(effortKey(target), efforts);
    return efforts;
  }

  /** The same if it is known already. Otherwise the page is read again once it is. */
  knownEfforts(target: Target): string[] | undefined {
    const key = effortKey(target);
    if (!this.efforts.has(key)) {
      this.efforts.set(key, undefined);
      void this.effortsOf(target).catch(() => this.efforts.set(key, [])).then(() => this.changed());
    }
    return this.efforts.get(key);
  }

  private changed(): void {
    this.listeners.forEach(listener => listener());
  }
}

const effortKey = ({ connection, model }: Target) => JSON.stringify([connection, model]);

function statusOf(result?: Discovery): string {
  if (!result) return 'checking…';
  if (result.error) return `unavailable (${result.error})`;
  return result.supported ? plural(result.models.length, 'model') : 'does not list its models';
}

export const connectionsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => connectionsList(new Endpoints(registry));
export const addConnectionPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => editPage(new Endpoints(registry));
export const roleModelsPage = ({ registry }: Pick<SurfaceContext, 'registry'>, role: ModelRole): PageSource => modelsPage(new Endpoints(registry), role);

/** Pages here follow the endpoints as they answer. */
const live = (endpoints: Endpoints, subject: string, load: () => Page): PageSource => ({
  subject,
  subscribe: endpoints.subscribe,
  load: () => {
    endpoints.start();
    return load();
  },
});

function connectionsList(endpoints: Endpoints): PageSource {
  return live(endpoints, 'model connections', () => ({
    kind: 'list',
    title: 'Model connections',
    rows: [
      ...connections(endpoints.config).map((entry, index): Row => ({
        id: `connection:${entry.name}`,
        label: entry.name,
        meta: [index === 0 && 'primary', entry.provider, entry.disabled ? 'disabled' : statusOf(endpoints.results.get(entry.name))].filter(Boolean).join(' · '),
        detail: entry.endpoint,
        open: { verb: 'open', page: connectionPage(endpoints, entry.name) },
      })),
      { id: 'add', label: 'Add a connection…', open: { verb: 'add', page: editPage(endpoints) } },
      { id: 'ally', label: 'Primary model and backups', open: { verb: 'open', page: modelsPage(endpoints, 'ally') } },
      { id: 'service', label: 'Background model and backups', open: { verb: 'open', page: modelsPage(endpoints, 'service') } },
      { id: 'vision', label: 'Vision model', meta: settings(endpoints.config).vision?.model ?? 'uses the primary model',
        open: { verb: 'open', page: modelsPage(endpoints, 'vision') } },
    ],
  }));
}

/** Without `next` the connection is removed. */
async function save(endpoints: Endpoints, original: string | undefined, next: Connection | undefined, to: 'back' | 'root' | 'stay'): Promise<Next> {
  const notice = await saveConnection(endpoints.registry, original, next);
  if (original) endpoints.forget(original);
  if (next && !next.disabled) void endpoints.check(next);
  return { to, notice, select: to === 'root' && next ? `connection:${next.name}` : undefined };
}

const connectionPage = (endpoints: Endpoints, name: string): PageSource => live(endpoints, `"${name}"`, () => {
  const entry = connections(endpoints.config).find(item => item.name === name);
  if (!entry) throw new Error('This connection no longer exists');
  const browse = (role: ModelRole, label: string): Row =>
    ({ id: role, label, open: { verb: 'browse', page: modelsPage(endpoints, role, name) } });
  return {
    kind: 'list',
    title: name,
    meta: entry.disabled ? 'disabled' : statusOf(endpoints.results.get(name)),
    facts: [{ label: 'Provider', value: entry.provider }, { label: 'URL', value: entry.endpoint }],
    rows: [
      ...(entry.disabled ? [] : [
        browse('ally', 'Choose the primary model here'),
        browse('service', 'Choose the background model here'),
        browse('vision', 'Choose the vision model here'),
        testRow(endpoints, entry),
      ]),
      { id: 'edit', label: 'Edit', open: { verb: 'edit', page: editPage(endpoints, entry) } },
      { id: 'toggle', label: entry.disabled ? 'Enable' : 'Disable', detail: entry.disabled ? undefined : 'It is also taken off the lists of backups.',
        run: { label: entry.disabled ? 'enable' : 'disable', run: () => save(endpoints, name, { ...entry, disabled: !entry.disabled }, 'stay') } },
      { id: 'remove', label: 'Remove…', danger: true, open: { verb: 'review', page: confirm({
        question: `Remove connection "${name}"?`,
        effect: 'Its address and key are deleted from your profile.',
        verb: 'Remove',
        run: () => save(endpoints, name, undefined, 'root'),
      }) } },
    ],
  };
});

const testRow = (endpoints: Endpoints, entry: Connection): Row => ({
  id: 'test', label: 'Test the connection',
  run: { label: 'test', abortable: true, run: async (_, signal) => {
    const result = await endpoints.check(entry, signal);
    signal.throwIfAborted();
    if (result.error) throw new Error(`${entry.endpoint} is unavailable: ${result.error}`);
    return { to: 'stay', notice: `${entry.name} works · ${statusOf(result)}` };
  } },
});

const editPage = (endpoints: Endpoints, original?: Connection): PageSource => question(
  original ? `Name of "${original.name}"` : 'Name of the connection',
  { placeholder: 'workstation', initial: original?.name },
  'continue',
  name => {
    if (!validName(name) || connections(endpoints.config).some(item => item.name !== original?.name && item.name === name)) {
      throw new Error('Use a new name of letters, numbers, dots, underscores or hyphens');
    }
    return { to: 'page', page: providerPage(endpoints, name, original) };
  },
);

type Provider = (typeof MODEL_PROVIDERS)[number];

const providerPage = (endpoints: Endpoints, name: string, original?: Connection): PageSource => live(endpoints, 'providers', () => ({
  kind: 'list',
  title: `Provider of ${name}`,
  selected: original?.provider,
  rows: MODEL_PROVIDERS.map((provider): Row => ({
    id: provider.value, label: provider.label, detail: provider.endpoint, current: provider.value === original?.provider,
    open: { verb: 'choose', page: endpointPage(endpoints, name, provider, original) },
  })),
}));

const endpointPage = (endpoints: Endpoints, name: string, provider: Provider, original?: Connection): PageSource => question(
  'Base URL',
  { placeholder: provider.endpoint, initial: original?.provider === provider.value ? original.endpoint : undefined },
  'continue',
  value => {
    const checked = validateConfigValue('endpoint', value);
    if (!checked.valid || new URL(value).search || new URL(value).hash) {
      throw new Error('Enter an HTTP or HTTPS URL without credentials, query or fragment');
    }
    const endpoint = checked.coercedValue as string;
    const review = (api_key: string | null) =>
      reviewPage(endpoints, provider, { name, provider: provider.value, endpoint, api_key, disabled: original?.disabled }, original);
    const keeps = original?.api_key && original.endpoint === endpoint && original.provider === provider.value;
    return { to: 'page', page: live(endpoints, 'authentication', () => ({
      kind: 'list',
      title: 'API key',
      facts: [{ label: 'URL', value: endpoint }],
      rows: [
        ...(keeps ? [{ id: 'keep', label: 'Keep the saved key', open: { verb: 'continue', page: review(original.api_key) } }] : []),
        { id: 'none', label: 'No API key', open: { verb: 'continue', page: review(null) } },
        { id: 'key', label: 'Enter an API key', open: { verb: 'type', page: question(
          'API key', { placeholder: 'Hidden while you type', secret: true }, 'continue', key => ({ to: 'page', page: review(key) })) } },
      ],
    })) };
  },
);

const reviewPage = (endpoints: Endpoints, provider: Provider, entry: Connection, original?: Connection): PageSource =>
  live(endpoints, 'connection', () => ({
    kind: 'list',
    title: `${original ? 'Save' : 'Add'} "${entry.name}"?`,
    facts: [
      { label: 'Provider', value: provider.label },
      { label: 'URL', value: entry.endpoint },
      { label: 'API key', value: entry.api_key ? 'set' : 'none' },
    ],
    rows: [
      { id: 'save', label: original ? 'Save' : 'Add', run: { label: original ? 'save' : 'add', run: () => save(endpoints, original?.name, entry, 'root') } },
      { ...testRow(endpoints, entry), id: 'test' },
    ],
  }));

/** Use a model, asking for its reasoning effort first when it has a choice of them. */
const targetRow = (endpoints: Endpoints, row: Pick<Row, 'id' | 'label' | 'meta' | 'detail'>, role: ModelRole, target: Target, backups: Target[] = []): Row => ({
  ...row,
  run: { label: 'use', abortable: true, run: async (_, signal) => {
    const adopt = async (effort?: string): Promise<Next> => ({ to: 'root', notice: await choose(endpoints.registry, role, target, backups, effort) });
    const efforts = await endpoints.effortsOf(target, signal);
    return efforts.length ? { to: 'page', page: effortPage(endpoints, target, efforts, adopt) } : adopt();
  } },
});

const effortPage = (endpoints: Endpoints, target: Target, efforts: string[], apply: (effort: string) => Promise<Next>): PageSource =>
  live(endpoints, 'reasoning effort', () => {
    const current = modelEffort(endpoints.config, target) ?? MODEL_DEFAULT_EFFORT;
    return {
      kind: 'list',
      title: 'Reasoning effort',
      meta: `${target.model} on ${target.connection}`,
      text: 'It is remembered for this model.',
      selected: current,
      rows: [MODEL_DEFAULT_EFFORT, ...efforts].map(effort => ({
        id: effort, label: effortLabel(effort), current: effort === current,
        meta: effort === MODEL_DEFAULT_EFFORT ? 'the model decides' : undefined,
        run: { label: 'use', run: () => apply(effort) },
      })),
    };
  });

/** The models that can do a kind of work, on every endpoint or only on one. */
const modelsPage = (endpoints: Endpoints, role: ModelRole, only?: string): PageSource => live(endpoints, 'models', () => {
  const { config, results, registry } = endpoints;
  const vision = settings(config).vision;
  const current = role === 'vision'
    ? { model: vision?.model, on: vision?.connection, backups: [] }
    : { model: route(config, role).model, on: route(config, role).preferred.name, backups: route(config, role).fallbacks };
  const asked = enabledConnections(config).filter(({ name }) => !only || name === only);
  const answers = asked.flatMap(({ name }) => results.get(name) ?? []);
  const waiting = asked.filter(({ name }) => !results.has(name)).map(({ name }) => name);
  const unavailable = answers.filter(({ error }) => error).map(({ entry }) => entry.name);
  // Some servers do not say whether a model takes images.
  const offered = role === 'vision'
    ? answers.map(answer => ({ ...answer, models: answer.models.filter(({ capabilities }) => capabilities?.images !== 'unsupported') }))
    : answers;
  const rows: Row[] = [];
  if (!only && current.model && current.on) rows.push({
    id: 'current', label: current.model, current: true,
    meta: [`on ${current.on}`, current.backups.length && `then ${current.backups.map(({ name }) => name).join(', ')}`].filter(Boolean).join(' · '),
    open: { verb: 'open', page: whereToRunPage(endpoints, role, current.model, [current.on]) },
  });
  rows.push(...groupModels(offered).map(([model, names]): Row => ({
    id: `model:${model}`, label: model, meta: names.join(', '),
    current: rows.length === 0 && current.model === model && names.includes(current.on ?? ''),
    open: { verb: 'choose', page: whereToRunPage(endpoints, role, model, names) },
  })));
  if (only) {
    rows.push({ id: 'manual', label: 'Enter a model ID…', open: { verb: 'type', page: question(
      'Model ID', { placeholder: 'model-name' }, 'continue', model => ({ to: 'page', page: whereToRunPage(endpoints, role, model, [only]) })) } });
  } else {
    const target = currentTarget(config, role);
    const efforts = target && endpoints.knownEfforts(target);
    if (target && efforts?.length) rows.push({
      id: 'effort', label: 'Reasoning effort', meta: effortLabel(modelEffort(config, target) ?? MODEL_DEFAULT_EFFORT),
      open: { verb: 'change', page: effortPage(endpoints, target, efforts, async effort =>
        ({ to: 'back', notice: await setEffort(registry, role, effort) })) },
    });
    if (role === 'vision' && vision) rows.push({ id: 'native', label: 'Use the primary model for images',
      run: { label: 'use', run: async () => ({ to: 'root', notice: await setVision(registry) }) } });
    if (role === 'service' && config.service_model) rows.push(followRow(registry));
    rows.push({ id: 'manage', label: 'Model connections…', open: { verb: 'open', page: connectionsList(endpoints) } });
  }
  return {
    kind: 'list',
    title: only ? `${ROLE_NAMES[role]} on ${only}` : ROLE_NAMES[role],
    meta: waiting.length ? `checking ${waiting.join(', ')}…` : undefined,
    text: unavailable.length ? `Unavailable: ${unavailable.join(', ')}`
      : role === 'vision' && !waiting.length && !groupModels(offered).length ? 'No model here is known to take images.' : undefined,
    rows,
  };
});

const followRow = (registry: ServiceRegistry): Row => ({
  id: 'follow', label: 'Follow the primary model and its backups',
  run: { label: 'use', run: async () => ({ to: 'root', notice: await followPrimary(registry) }) },
});

const whereToRunPage = (endpoints: Endpoints, role: ModelRole, model: string, names: string[]): PageSource => live(endpoints, 'connections', () => {
  const { config } = endpoints;
  const entryOf = (name: string) => connections(config).find(entry => entry.name === name);
  if (role === 'vision') {
    return {
      kind: 'list',
      title: model,
      text: 'New images and up to 2,000 characters of your message are sent there.',
      rows: names.map(connection => targetRow(endpoints,
        { id: connection, label: `Use on ${connection}`, detail: entryOf(connection)?.endpoint }, role, { connection, model })),
    };
  }
  const current = route(config, role);
  return {
    kind: 'list',
    title: model,
    rows: names.flatMap((connection): Row[] => {
      const target = { connection, model };
      const entry = entryOf(connection);
      const active = current.preferred.name === connection && current.model === model;
      return [
        targetRow(endpoints, { id: connection, label: `Use on ${connection} only`, detail: entry?.endpoint }, role, target),
        ...(providerPinsConversation(entry?.provider) ? [] : [{
          id: `backups:${connection}`, label: `Use on ${connection} with backups…`,
          detail: 'When it does not answer, Ally goes on with the next one.',
          open: { verb: 'choose', page: backupsPage(endpoints, role, target,
            active ? current.fallbacks.map(({ name, model: id }) => ({ connection: name, model: id })) : []) },
        }]),
      ];
    }),
  };
});

function backupsPage(endpoints: Endpoints, role: Slot, target: Target, initial: Target[]): PageSource {
  // Kept while the surface is open. Nothing is saved until it is approved.
  let backups = initial;
  const change = (next: Target[], steps = 1, select?: string): Next => {
    backups = next;
    return { to: 'back', steps, select };
  };
  const backupPage = (backup: Target): PageSource => live(endpoints, 'backup', () => {
    const others = backups.filter(item => item !== backup);
    return {
      kind: 'list',
      title: `Backup on ${backup.connection}`,
      meta: backup.model,
      rows: [
        { id: 'first', label: 'Try it first', run: { label: 'move', run: async () => change([backup, ...others]) } },
        { id: 'remove', label: 'Take it off the list', run: { label: 'remove', run: async () => change(others) } },
      ],
    };
  });
  const modelOnPage = (connection: Connection): PageSource => live(endpoints, 'models', () => ({
    kind: 'list',
    title: `Same model on ${connection.name}`,
    facts: [{ label: 'URL', value: connection.endpoint }],
    selected: `model:${target.model}`,
    rows: [
      ...(endpoints.results.get(connection.name)?.models ?? []).map(({ name }): Row => ({
        id: `model:${name}`, label: name, meta: name === target.model ? 'same ID' : undefined,
        run: { label: 'add', run: async () => change([...backups, { connection: connection.name, model: name }], 1, 'save') },
      })),
      { id: 'manual', label: 'Enter a model ID…', open: { verb: 'type', page: question(
        `Model ID on ${connection.name}`, { placeholder: target.model }, 'add', model =>
          change([...backups, { connection: connection.name, model }], 2, 'save')) } },
    ],
  }));
  return live(endpoints, 'backups', () => {
    const free = enabledConnections(endpoints.config).filter(({ name, provider }) =>
      !providerPinsConversation(provider) && name !== target.connection && !backups.some(({ connection }) => connection === name));
    return {
      kind: 'list',
      title: `${target.model} on ${target.connection}`,
      meta: plural(backups.length, 'backup'),
      text: 'A backup receives this conversation and its tool results.',
      rows: [
        ...backups.map((backup, index): Row => ({
          id: `backup:${backup.connection}`, label: `${index + 1}. ${backup.connection}`, meta: backup.model,
          open: { verb: 'change', page: backupPage(backup) },
        })),
        ...free.map((entry): Row => ({
          id: `add:${entry.name}`, label: `Add ${entry.name}…`, meta: statusOf(endpoints.results.get(entry.name)), detail: entry.endpoint,
          open: { verb: 'add', page: modelOnPage(entry) },
        })),
        targetRow(endpoints, { id: 'save', label: backups.length ? 'Save this order' : `Use on ${target.connection} only` }, role, target, backups),
      ],
    };
  });
}
