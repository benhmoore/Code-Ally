/** Which model does a kind of work, on which endpoint, and what takes over when it does not answer. */
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { settingName } from '@config/metadata.js';
import {
  connections, modelEffort, route, type Connection, type ModelRole, type Target,
} from '@config/modelConnections.js';
import { providerPinsConversation } from '@config/providers.js';
import { effortLabel } from '@config/reasoningEffort.js';
import { choose, currentTarget, followPrimary, setEffort, setVision } from '@services/ModelConnections.js';
import { doubtAbout, enabledConnections, groupModels, problemOf } from '@services/modelCatalog.js';
import type { Next, PageSource, Row, Verb } from '../pages/page.js';
import { fileSize, plural } from '@utils/format.js';
import { question } from './context.js';
import { CHECKING_MODEL, live, orAsk, statusOf, type Endpoints } from './endpoints.js';

export const MODEL_EXAMPLE = 'qwen3-coder:30b';
const ROLE_NAMES: Record<ModelRole, string> = { ally: 'Primary model', service: 'Background model', vision: 'Vision model' };

/** What is being chosen, and where a choice leads. */
interface Choice {
  endpoints: Endpoints;
  role: ModelRole;
  /** `close` where choosing was all there was to do. */
  done: 'root' | 'close';
}

const USE = { label: 'use', abortable: true, progress: CHECKING_MODEL } as const;

/** Use a model. Ask first when it may not be there, and for its reasoning effort when it has a choice of them. */
const targetRow = (choice: Choice, row: Pick<Row, 'id' | 'label' | 'meta' | 'detail' | 'current'>, target: Target, backups: Target[] = []): Row => ({
  ...row,
  run: { ...USE, run: (_, signal) => pick(choice, target, backups, signal) },
});

async function pick(choice: Choice, target: Target, backups: Target[], signal: AbortSignal): Promise<Next> {
  const { endpoints, role } = choice;
  const now = currentTarget(endpoints.config, role);
  const same = now?.model === target.model && now.connection === target.connection;
  const doubt = same ? undefined : doubtAbout(await endpoints.resultOf(target.connection, signal), target.model);
  return orAsk(target.model, doubt, signal, (stop, asked) => adopt(choice, target, backups, stop, asked));
}

async function adopt({ endpoints, role, done }: Choice, target: Target, backups: Target[], signal: AbortSignal, replace: boolean): Promise<Next> {
  const save = async (effort: string | undefined, stop: AbortSignal): Promise<Next> => {
    const { confirmation, message } = await choose(endpoints.registry, role, target, backups, effort, stop);
    return confirmation ? { to: done, notice: confirmation } : { to: done, remark: message };
  };
  const efforts = await endpoints.effortsOf(target, signal);
  return efforts.length ? { to: 'page', page: effortPage(endpoints, target, efforts, { ...USE, run: save }), replace } : save(undefined, signal);
}

const effortPage = (endpoints: Endpoints, target: Target, efforts: string[], apply: Verb<string>): PageSource =>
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
        run: { ...apply, run: (_, signal) => apply.run(effort, signal) },
      })),
    };
  });

export interface ModelsPageOptions extends Choice {
  /** Only what this connection has. */
  only?: string;
  /** Rows that lead elsewhere. */
  more?: readonly Row[];
}

/** The models that can do a kind of work. The same page for every kind, however many endpoints there are. */
export function modelsPage({ only, more = [], ...choice }: ModelsPageOptions): PageSource {
  const { endpoints, role, done } = choice;
  const read = live(endpoints, 'models', () => {
    const { config, results, registry } = endpoints;
    const enabled = enabledConnections(config);
    const asked = enabled.filter(({ name }) => !only || name === only);
    const answers = asked.flatMap(({ name }) => results.get(name) ?? []);
    const waiting = asked.filter(({ name }) => !results.has(name)).map(({ name }) => name);
    const failed = answers.filter(({ error }) => error);
    // Some servers do not say whether a model takes images.
    const offered = role === 'vision'
      ? answers.map(answer => ({ ...answer, models: answer.models.filter(({ capabilities }) => capabilities?.images !== 'unsupported') }))
      : answers;
    const groups = groupModels(offered);

    const target = currentTarget(config, role);
    const inUse = target && (!only || target.connection === only) ? target : undefined;
    const backups = inUse && role !== 'vision' ? route(config, role).fallbacks : [];
    // The model in use is there even when nothing lists it.
    if (inUse && !waiting.length && !groups.some(([model]) => model === inUse.model)) groups.unshift([inUse.model, [inUse.connection]]);
    const sizeOf = (model: string) => answers.flatMap(({ models }) => models).find(({ name, size }) => name === model && size)?.size;

    /** With one place to run, no backups to offer and nothing to be told about it, choosing the model is all there is. */
    const settled = (on: string[]): boolean => {
      if (role === 'vision') return false;
      if (enabled.length === 1) return true;
      return on.length === 1 && providerPinsConversation(enabled.find(({ name }) => name === on[0])?.provider);
    };
    const modelRow = (row: Pick<Row, 'id' | 'label' | 'meta' | 'current'>, model: string, on: string[]): Row =>
      settled(on)
        ? targetRow(choice, row, { connection: on[0]!, model })
        : { ...row, open: { verb: 'choose', page: whereToRunPage(choice, model, on) } };
    const rows: Row[] = groups.map(([model, names]) => {
      const current = inUse?.model === model && names.includes(inUse.connection);
      const size = sizeOf(model);
      return modelRow({
        id: `model:${model}`, label: model, current,
        meta: [
          enabled.length > 1 && !only && (current ? `on ${inUse.connection}` : names.join(', ')),
          current && backups.length > 0 && `then ${backups.map(({ name }) => name).join(', ')}`,
          size && fileSize(size),
        ],
      }, model, names);
    });
    const actions: Row[] = [{ id: 'manual', label: 'Enter a model name…', open: { verb: 'type', page: question(
      'Model name', { example: MODEL_EXAMPLE }, { ...USE, run: async (model, signal) => {
        const on = asked.map(({ name }) => name);
        return settled(on)
          ? pick(choice, { connection: on[0]!, model }, [], signal)
          : { to: 'page', page: whereToRunPage(choice, model, on) };
      } }) } }];
    if (failed.length) actions.push({ id: 'retry', label: failed.length > 1 ? 'Try the servers again' : 'Try the server again',
      run: { label: 'retry', abortable: true, run: async (_, signal) => {
        await Promise.all(failed.map(({ entry }) => endpoints.check(entry, signal)));
        return { to: 'stay' };
      } } });
    if (!only) {
      const efforts = target && endpoints.knownEfforts(target);
      if (target && efforts?.length) actions.push({
        id: 'effort', label: 'Reasoning effort', meta: effortLabel(modelEffort(config, target) ?? MODEL_DEFAULT_EFFORT),
        open: { verb: 'change', page: effortPage(endpoints, target, efforts,
          { label: 'use', run: async effort => ({ to: 'back', notice: await setEffort(registry, role, effort) }) }) },
      });
      if (role === 'vision' && target) actions.push({ id: 'native', label: 'Use the primary model for images',
        run: { label: 'use', run: async () => ({ to: done, notice: await setVision(registry) }) } });
      if (role === 'service' && config.service_model) actions.push({ id: 'follow', label: 'Follow the primary model and its backups',
        run: { label: 'use', run: async () => ({ to: done, notice: await followPrimary(registry) }) } });
      actions.push(...more);
    }

    const silent = answers.length > 0 && !waiting.length && !failed.length && !groupModels(offered).length;
    return {
      kind: 'list',
      title: only ? `${ROLE_NAMES[role]} on ${only}` : ROLE_NAMES[role],
      meta: waiting.length ? `checking ${waiting.join(', ')}…` : undefined,
      text: failed.length ? failed.map(problemOf).join('. ')
        : !silent ? undefined
        : role === 'vision' ? 'No model here is known to take images.'
        : answers.some(({ supported }) => supported) ? 'The server has no models.' : 'The server does not list its models.',
      selected: inUse && `model:${inUse.model}`,
      rows,
      actions,
    };
  });
  return { ...read, load: async signal => {
    // Nothing is worth showing before the first answer, which is quick unless something is wrong.
    if (!endpoints.results.size) await endpoints.start();
    return read.load(signal);
  } };
}

const whereToRunPage = (choice: Choice, model: string, names: string[]): PageSource => live(choice.endpoints, 'connections', () => {
  const { role } = choice;
  const { config } = choice.endpoints;
  const entryOf = (name: string) => connections(config).find(entry => entry.name === name);
  if (role === 'vision') {
    return {
      kind: 'list',
      title: model,
      text: 'New images and up to 2,000 characters of your message are sent there.',
      rows: names.map(connection => targetRow(choice,
        { id: connection, label: `Use on ${connection}`, detail: entryOf(connection)?.endpoint }, { connection, model })),
    };
  }
  const current = route(config, role);
  return {
    kind: 'list',
    title: model,
    text: 'Choose the connection that runs this model.',
    rows: names.flatMap((connection): Row[] => {
      const target = { connection, model };
      const entry = entryOf(connection);
      const active = current.preferred.name === connection && current.model === model;
      return [
        targetRow(choice, { id: connection, label: `Use on ${connection}`, detail: entry?.endpoint }, target),
        ...(providerPinsConversation(entry?.provider) ? [] : [{
          id: `backups:${connection}`, label: `Use on ${connection} with backups…`,
          detail: 'When it does not answer, Ally goes on with the next one.',
          open: { verb: 'choose', page: backupsPage(choice, target,
            active ? current.fallbacks.map(({ name, model: id }) => ({ connection: name, model: id })) : []) },
        }]),
      ];
    }),
  };
});

function backupsPage(choice: Choice, target: Target, initial: Target[]): PageSource {
  const { endpoints } = choice;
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
    facts: [{ label: settingName('endpoint'), value: connection.endpoint }],
    selected: `model:${target.model}`,
    rows: (endpoints.results.get(connection.name)?.models ?? []).map(({ name }): Row => ({
      id: `model:${name}`, label: name, meta: name === target.model ? 'same name' : undefined,
      run: { label: 'add', run: async () => change([...backups, { connection: connection.name, model: name }], 1, 'save') },
    })),
    actions: [{ id: 'manual', label: 'Enter a model name…', open: { verb: 'type', page: question(
      `Model name on ${connection.name}`, { initial: target.model },
      { ...USE, label: 'add', run: async (model, signal) => {
        const doubt = doubtAbout(await endpoints.resultOf(connection.name, signal), model);
        return orAsk(model, doubt, signal, async (_, asked) =>
          change([...backups, { connection: connection.name, model }], asked ? 3 : 2, 'save'));
      } }) } }],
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
      ],
      actions: [targetRow(choice, { id: 'save', label: backups.length ? 'Save this order' : `Use on ${target.connection} without backups` }, target, backups)],
    };
  });
}
