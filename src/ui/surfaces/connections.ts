/** Where models run: the saved endpoints. Each part of one is changed on its own. */
import { parseEndpoint } from '@config/endpoint.js';
import { settingName } from '@config/metadata.js';
import { connections, settings, validName, whyNot, type Connection, type ModelRole } from '@config/modelConnections.js';
import { getModelProvider, MODEL_PROVIDERS, type ModelProvider } from '@config/providers.js';
import { currentTarget, moveQuestion, saveConnection } from '@services/ModelConnections.js';
import { identityChangeBlock } from '@services/modelIdentity.js';
import { discoverConnection, problemOf } from '@services/modelCatalog.js';
import { confirm } from '../pages/confirmation.js';
import { textOf } from '../pages/formState.js';
import { page, type Next, type PageSource, type Row, type TextField } from '../pages/page.js';
import { question, type SurfaceContext } from './context.js';
import { Endpoints, keyField, keyStatus, live, PROVIDER_QUESTION, statusOf, validateEndpoint } from './endpoints.js';
import { modelsPage } from './model.js';
import { joined } from '@utils/format.js';

/** What a role does that has no model of its own. */
export const FOLLOWS = 'uses the primary model';

type Context = Pick<SurfaceContext, 'registry'>;

export const connectionsPage = ({ registry }: Context): PageSource => connectionsList(new Endpoints(registry));
export const addConnectionPage = ({ registry }: Context): PageSource => addPage(new Endpoints(registry));

/** Choose the model of a role, on any endpoint. */
export function modelPage({ registry }: Context, role: ModelRole): PageSource {
  const endpoints = new Endpoints(registry);
  return modelsPage({ endpoints, role, done: 'close', more: [
    { id: 'manage', label: 'Model connections…', open: { verb: 'open', page: connectionsList(endpoints) } },
  ] });
}

function connectionsList(endpoints: Endpoints): PageSource {
  const modelsOf = (role: ModelRole): Row['open'] => ({ verb: 'open', page: modelsPage({ endpoints, role, done: 'root' }) });
  return live(endpoints, 'model connections', () => ({
    kind: 'list',
    title: 'Model connections',
    rows: connections(endpoints.config).map((entry, index): Row => ({
      id: `connection:${entry.name}`,
      label: entry.name,
      meta: [index === 0 && 'primary', entry.disabled ? 'disabled' : statusOf(endpoints.results.get(entry.name)), getModelProvider(entry.provider).label],
      detail: entry.endpoint,
      open: { verb: 'open', page: connectionPage(endpoints, entry.name) },
    })),
    actions: [
      { id: 'add', label: 'Add a connection…', unavailable: overridden(endpoints), open: { verb: 'add', page: addPage(endpoints) } },
      { id: 'ally', label: 'Primary model and backups', meta: currentTarget(endpoints.config, 'ally')?.model ?? 'not set', open: modelsOf('ally') },
      { id: 'service', label: 'Background model and backups', meta: endpoints.config.service_model ?? FOLLOWS, open: modelsOf('service') },
      { id: 'vision', label: 'Vision model', meta: settings(endpoints.config).vision?.model ?? FOLLOWS, open: modelsOf('vision') },
    ],
  }));
}

/** Settings that a launch replaced are not the saved ones, so they cannot be changed from here. */
const overridden = ({ registry }: Endpoints): string | undefined =>
  registry.getRequired('config_manager').hasConnectionOverrides() ? 'set for this launch only' : undefined;

/** Save a connection and ask it again what it has. Without `next` it is removed. */
async function save(endpoints: Endpoints, original: string | undefined, next?: Connection): Promise<string> {
  const notice = await saveConnection(endpoints.registry, original, next);
  if (original) endpoints.forget(original);
  if (next && !next.disabled) void endpoints.check(next);
  return notice;
}

const nameField = (endpoints: Endpoints, original?: string): Omit<TextField, 'kind' | 'id' | 'label'> => ({
  example: 'workstation',
  initial: original,
  validate: name => validName(name.trim()) && !connections(endpoints.config).some(item => item.name !== original && item.name === name.trim())
    ? undefined : 'Use a new name of letters, numbers, dots, underscores or hyphens',
});

const providerRows = (current: ModelProvider | undefined, open: (provider: ModelProvider) => Pick<Row, 'open' | 'run'>): Row[] =>
  MODEL_PROVIDERS.map(({ value, label, endpoint }) => ({ id: value, label, detail: endpoint, current: value === current, ...open(value) }));

/** The page of the primary connection, at the part of it that a setting is about. */
export function primaryConnectionPage({ registry }: Context, part: 'provider' | 'endpoint' | 'key'): PageSource {
  const endpoints = new Endpoints(registry);
  return connectionPage(endpoints, settings(endpoints.config).primary, part);
}

function connectionPage(endpoints: Endpoints, initialName: string, selected?: string): PageSource {
  // The page stays with its connection when that gets another name.
  let name = initialName;
  return live(endpoints, `"${initialName}"`, () => {
    const entry = connections(endpoints.config).find(item => item.name === name);
    if (!entry) throw new Error('This connection no longer exists');
    const { api_key: key } = entry;
    const change = async (changes: Partial<Connection>, steps = 1): Promise<Next> =>
      ({ to: 'back', steps, notice: await save(endpoints, name, { ...entry, ...changes }) });
    /** A key belongs to where it was entered for, so it does not follow the connection elsewhere. */
    const move = async (changes: Partial<Connection>): Promise<Next> => {
      const block = name === settings(endpoints.config).primary && identityChangeBlock(endpoints.registry, changes);
      if (block) throw new Error(block);
      const question = moveQuestion(entry, changes);
      return question
        ? { to: 'page', page: confirm({ ...question, run: () => change({ ...changes, api_key: null }, 2) }) }
        : change(changes);
    };
    const locked = overridden(endpoints);
    const stays = locked ?? whyNot(endpoints.config, name, 'move');
    const needed = locked ?? whyNot(endpoints.config, name, 'remove');
    const browse = (role: ModelRole, label: string): Row =>
      ({ id: role, label, open: { verb: 'browse', page: modelsPage({ endpoints, role, only: name, done: 'root' }) } });
    return {
      kind: 'list',
      title: name,
      meta: entry.disabled ? 'disabled' : statusOf(endpoints.results.get(name)),
      selected,
      rows: [],
      actions: [
        ...(entry.disabled ? [] : [
          browse('ally', 'Choose the primary model here'),
          browse('service', 'Choose the background model here'),
          browse('vision', 'Choose the vision model here'),
          testRow(endpoints, entry),
        ]),
        { id: 'name', label: 'Name', meta: name, unavailable: locked, open: { verb: 'edit', page: question('Name', nameField(endpoints, name), { label: 'save', run: async next => {
          const saved = await change({ name: next });
          name = next;
          return saved;
        } }) } },
        { id: 'provider', label: settingName('provider'), meta: getModelProvider(entry.provider).label, unavailable: stays, open: { verb: 'change', page: page('providers', () => ({
          kind: 'list', title: `Provider of ${name}`, text: PROVIDER_QUESTION,
          rows: providerRows(entry.provider, provider => ({ run: { label: 'save', run: async () => provider === entry.provider
            ? { to: 'back' }
            : move({
              provider,
              // An address nobody chose follows the provider.
              ...(entry.endpoint === getModelProvider(entry.provider).endpoint && { endpoint: getModelProvider(provider).endpoint }),
            }) } })),
        })) } },
        { id: 'endpoint', label: settingName('endpoint'), meta: entry.endpoint, unavailable: stays, open: { verb: 'edit', page: question(
          settingName('endpoint'), { initial: entry.endpoint, validate: validateEndpoint }, { label: 'save', run: async text => {
            const endpoint = parseEndpoint(text)!;
            return endpoint === entry.endpoint ? { to: 'back' } : move({ endpoint });
          } }) } },
        { id: 'key', label: settingName('api_key'), meta: keyStatus(entry), unavailable: locked, open: { verb: key ? 'replace' : 'set', page: question(
          settingName('api_key'), { secret: true, hint: key ? 'It replaces the saved key' : undefined },
          { label: 'save', run: text => change({ api_key: text }) }) } },
        ...(key ? [{ id: 'forget', label: 'Remove the API key…', danger: true, unavailable: locked, open: { verb: 'review', page: confirm({
          question: `Remove the API key of "${name}"?`, effect: 'It is deleted from your settings.', verb: 'Remove', danger: true,
          run: () => change({ api_key: null }),
        }) } }] : []),
        { id: 'toggle', label: entry.disabled ? 'Enable' : 'Disable', unavailable: needed, detail: entry.disabled ? undefined : 'It is also taken off the lists of backups.',
          run: { label: entry.disabled ? 'enable' : 'disable', run: async () =>
            ({ to: 'stay', notice: await save(endpoints, name, { ...entry, disabled: !entry.disabled }) }) } },
        { id: 'remove', label: 'Remove…', danger: true, unavailable: needed, open: { verb: 'review', page: confirm({
          question: `Remove connection "${name}"?`,
          effect: 'Its address and key are deleted from your settings.',
          verb: 'Remove',
          danger: true,
          run: async () => ({ to: 'root', notice: await save(endpoints, name) }),
        }) } },
      ],
    };
  });
}

const testRow = (endpoints: Endpoints, entry: Connection): Row => ({
  id: 'test', label: 'Test the connection',
  run: { label: 'test', abortable: true, run: async (_, signal) => {
    const result = await endpoints.check(entry, signal);
    signal.throwIfAborted();
    if (result.error) throw new Error(problemOf(result));
    return { to: 'stay', notice: joined(`${entry.name} works`, statusOf(result)) };
  } },
});

const addPage = (endpoints: Endpoints): PageSource => page('providers', () => ({
  kind: 'list',
  title: 'Add a connection',
  text: PROVIDER_QUESTION,
  rows: providerRows(undefined, provider => ({ open: { verb: 'choose', page: detailsPage(endpoints, provider) } })),
}));

const detailsPage = (endpoints: Endpoints, provider: ModelProvider): PageSource => page('connection', () => {
  const { label, endpoint } = getModelProvider(provider);
  const add = async (entry: Connection): Promise<Next> =>
    ({ to: 'root', notice: await save(endpoints, undefined, entry), select: `connection:${entry.name}` });
  return {
    kind: 'form',
    title: 'Add a connection',
    meta: label,
    layout: 'stack',
    fields: [
      { kind: 'text', id: 'name', label: 'Name', ...nameField(endpoints) },
      { kind: 'text', id: 'endpoint', label: settingName('endpoint'), initial: endpoint, validate: validateEndpoint },
      keyField(provider),
    ],
    submit: { label: 'add', abortable: true, progress: 'Connecting', run: async (values, signal) => {
      const entry: Connection = {
        name: textOf(values, 'name'), provider, endpoint: parseEndpoint(textOf(values, 'endpoint'))!, api_key: textOf(values, 'key') || null,
      };
      const problem = problemOf(await discoverConnection(entry, signal));
      signal.throwIfAborted();
      return problem
        ? { to: 'page', page: confirm({ question: `Add "${entry.name}" anyway?`, effect: `${problem}.`, verb: 'Add', danger: false, run: () => add(entry) }) }
        : add(entry);
    } },
  };
});
