import React, { useCallback, useEffect, useReducer, useRef } from 'react';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import {
  connections,
  route,
  validName,
  type Connection,
  type Slot,
  type ModelRole,
  modelEffort,
  settings,
  type Target,
} from '@config/modelConnections.js';
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { effortLabel } from '@config/reasoningEffort.js';
import { MODEL_PROVIDERS, providerPinsConversation } from '@config/providers.js';
import { validateConfigValue } from '@config/defaults.js';
import {
  choose,
  currentTarget,
  setEffort,
  setVision,
  followPrimary,
  saveConnection,
} from '@services/ModelConnections.js';
import { groupModels, type Discovery } from '@services/modelCatalog.js';
import { listProviderModels, offeredEfforts } from '@llm/ProviderAdapter.js';
import { ManagementMenu, type MenuPage, type MenuRow } from './ManagementMenu.js';

function field(
  title: string,
  placeholder: string,
  next: (value: string) => MenuPage,
  secret = false,
  initial?: string
): MenuPage {
  return { title, rows: [], input: { placeholder, next, secret, initial } };
}

function status(result?: Discovery) {
  if (!result) return 'Checking…';
  if (result.error) return 'Unavailable · ' + result.error;
  return result.supported ? result.models.length + ' models' : 'Manual model ID';
}

export function ConnectionManager({
  registry,
  slot,
  add,
  onClose,
}: {
  registry: ServiceRegistry;
  slot?: ModelRole;
  add?: boolean;
  onClose: () => void;
}) {
  const manager = registry.getRequired('config_manager');
  const results = useRef(new Map<string, Discovery>()).current;
  const controllers = useRef(new Map<string, AbortController>()).current;
  const [, refresh] = useReducer(n => n + 1, 0);
  const check = useCallback(
    async (entry: Connection) => {
      controllers.get(entry.name)?.abort();
      const controller = new AbortController();
      controllers.set(entry.name, controller);
      const result = { entry, ...(await listProviderModels(entry, 5000, controller.signal)) };
      if (!controller.signal.aborted) {
        results.set(entry.name, result);
        refresh();
      }
      return status(result);
    },
    [controllers, results]
  );
  useEffect(() => {
    for (const c of connections(manager.getConfig())) if (!c.disabled) void check(c);
    return () => {
      for (const controller of controllers.values()) controller.abort();
    };
  }, [manager, controllers, check]);

  // Offered reasoning levels per connection and model. Looking them up can need
  // the server (Ollama's thinking capability), so pages show a row only once known.
  const offers = useRef(new Map<string, string[]>()).current;
  const pendingOffers = useRef(new Set<string>()).current;
  const levelsFor = (connection: string, model: string): string[] | undefined => {
    const key = JSON.stringify([connection, model]);
    const known = offers.get(key);
    if (known) return known;
    const entry = connections(manager.getConfig()).find(c => c.name === connection);
    if (!entry) return [];
    if (!pendingOffers.has(key)) {
      pendingOffers.add(key);
      void offeredEfforts(entry, model, results.get(connection)?.models.find(m => m.name === model))
        .catch(() => [] as string[])
        .then(levels => {
          offers.set(key, levels);
          refresh();
        });
    }
    return undefined;
  };

  const effortRows = (target: Target, levels: string[], apply: (effort: string) => Promise<string>): MenuRow[] => {
    const config = manager.getConfig();
    const current = modelEffort(config, target) ?? MODEL_DEFAULT_EFFORT;
    return [MODEL_DEFAULT_EFFORT, ...levels].map(value => ({
      id: 'effort:' + value,
      label: effortLabel(value) + (value === current ? ' · current' : ''),
      detail: value === MODEL_DEFAULT_EFFORT ? 'Send no reasoning effort; the model decides' : undefined,
      after: { root: true },
      run: () => apply(value),
    }));
  };

  const effortPage = (target: Target, levels: string[], apply: (effort: string) => Promise<string>): MenuPage => ({
    title: 'Reasoning effort',
    meta: target.model + ' · ' + target.connection,
    description: 'Remembered for this model and restored whenever you switch back to it.',
    rows: effortRows(target, levels, apply),
  });

  // Applies a model choice, asking for its reasoning effort first when the model has levels.
  const commit = (
    id: string,
    label: string,
    role: ModelRole,
    target: Target,
    backups: Target[] = []
  ): MenuRow => {
    const levels = levelsFor(target.connection, target.model);
    if (levels?.length)
      return {
        id,
        label,
        open: () => effortPage(target, levels, effort => choose(registry, role, target, backups, effort)),
      };
    return {
      id,
      label,
      detail: levels ? undefined : 'Checking reasoning effort…',
      after: { root: true },
      run: async () => {
        if (!levels && !offers.has(JSON.stringify([target.connection, target.model])))
          throw new Error('Still checking reasoning effort. Try again.');
        return choose(registry, role, target, backups);
      },
    };
  };

  const save = (original?: string, next?: Connection): MenuRow => ({
    id: 'save',
    label: next ? 'Save connection' : 'Remove connection',
    danger: !next,
    after: { root: true, select: next && 'host:' + next.name },
    run: async () => {
      const message = await saveConnection(registry, original, next);
      if (original) {
        controllers.get(original)?.abort();
        results.delete(original);
      }
      if (next && !next.disabled) void check(next);
      return message;
    },
  });

  const edit = (original?: Connection): MenuPage =>
    field(
      'Connection name',
      original?.name ?? 'workstation',
      name => {
        if (
          !validName(name) ||
          connections(manager.getConfig()).some(c => c.name !== original?.name && c.name === name)
        )
          throw new Error('Use a unique name with letters, numbers, dots, underscores or hyphens.');
        return {
          title: 'Provider for ' + name,
          rows: MODEL_PROVIDERS.map(p => ({
            id: p.value,
            label: p.label,
            detail: p.endpoint,
            open: () =>
              field(
                'Base URL',
                p.endpoint,
                value => {
                  const validation = validateConfigValue('endpoint', value);
                  if (!validation.valid || new URL(value).search || new URL(value).hash)
                    throw new Error('Enter an HTTP or HTTPS base URL without credentials, query or fragment.');
                  const endpoint = validation.coercedValue as string;
                  const review = (api_key: string | null): MenuPage => {
                    const entry = { name, provider: p.value, endpoint, api_key, disabled: original?.disabled };
                    return {
                      title: 'Review ' + name,
                      meta: p.label + (api_key ? ' · key configured' : ' · no key'),
                      description: endpoint,
                      rows: [
                        {
                          id: 'test',
                          label: 'Test connection',
                          run: async () => status({ entry, ...(await listProviderModels(entry)) }),
                        },
                        save(original?.name, entry),
                      ],
                    };
                  };
                  const rows: MenuRow[] = [
                    { id: 'none', label: 'No API key', open: () => review(null) },
                    { id: 'key', label: 'Enter API key', open: () => field('API key', 'Hidden', review, true) },
                  ];
                  if (original?.api_key && original.endpoint === endpoint && original.provider === p.value)
                    rows.unshift({ id: 'keep', label: 'Keep existing key', open: () => review(original.api_key) });
                  return { title: 'Authentication', description: endpoint, rows };
                },
                false,
                original?.provider === p.value ? original.endpoint : undefined
              ),
          })),
        };
      },
      false,
      original?.name
    );

  const follow: MenuRow = {
    id: 'follow',
    label: 'Follow primary model and backups',
    after: { root: true },
    run: () => followPrimary(registry),
  };

  const pin = (role: ModelRole, target: Target): MenuRow =>
    commit('pin:' + role + target.connection, 'Pin to ' + target.connection, role, target);

  const order = (role: Slot, target: Target, backups: Target[]): MenuPage => {
    const config = manager.getConfig();
    const available = connections(config).filter(
      c =>
        !c.disabled &&
        !providerPinsConversation(c.provider) &&
        c.name !== target.connection &&
        !backups.some(t => t.connection === c.name)
    );
    const append = (connection: string, model: string) => order(role, target, [...backups, { connection, model }]);
    const rows: MenuRow[] = backups.map((t, i) => ({
      id: 'backup:' + t.connection,
      label: i + 1 + '. ' + t.connection + ' · ' + t.model,
      open: () => {
        const rest = backups.filter(b => b !== t);
        return {
          title: t.connection,
          rows: [
            { id: 'first', label: 'Move to first backup', open: () => order(role, target, [t, ...rest]) },
            { id: 'remove', label: 'Remove backup', open: () => order(role, target, rest) },
          ],
        };
      },
    }));
    for (const c of available)
      rows.push({
        id: 'append:' + c.name,
        label: '+ ' + c.name,
        detail: c.endpoint + ' · ' + status(results.get(c.name)),
        open: () => ({
          title: 'Equivalent model on ' + c.name,
          description: c.endpoint,
          rows: [
            ...(results.get(c.name)?.models ?? []).map(({ name }) => ({
              id: 'model:' + name,
              label: name + (name === target.model ? ' · same ID' : ''),
              open: () => append(c.name, name),
            })),
            {
              id: 'manual',
              label: 'Enter model ID',
              open: () => field('Equivalent model ID', target.model, id => append(c.name, id)),
            },
          ],
        }),
      });
    rows.push(
      commit(
        'apply',
        backups.length ? 'Approve and save fallback order' : 'Pin to ' + target.connection,
        role,
        target,
        backups
      )
    );
    return {
      title: target.model + ' · prefer ' + target.connection,
      meta: backups.length + ' backups',
      description: 'Backups can receive this conversation and tool results. Confirm model compatibility and costs.',
      rows,
    };
  };

  const choices = (role: ModelRole, model: string, names: string[]): MenuPage => {
    const config = manager.getConfig();
    if (role === 'vision')
      return {
        title: model,
        description: 'Send new images and up to 2,000 characters of the current request to this connection.',
        rows: names.map(connection => ({
          ...pin(role, { connection, model }),
          detail: connections(config).find(c => c.name === connection)?.endpoint,
        })),
      };
    const current = route(config, role);
    const rows: MenuRow[] = [];
    for (const connection of names) {
      const target = { connection, model };
      const entry = connections(config).find(c => c.name === connection);
      rows.push({ ...pin(role, target), detail: entry?.endpoint + ' · clears previous backups' });
      if (!providerPinsConversation(entry?.provider))
        rows.push({
          id: 'order:' + connection,
          label: 'Automatic · prefer ' + connection + ' · configure backups',
          open: () =>
            order(
              role,
              target,
              current.preferred.name === connection && current.model === model
                ? current.fallbacks.map(c => ({ connection: c.name, model: c.model }))
                : []
            ),
        });
    }
    return { title: model, description: 'Choose a pinned connection or approve backups in order.', rows };
  };

  const catalog = (role: ModelRole, host?: string): MenuPage => {
    const config = manager.getConfig();
    const vision = settings(config).vision;
    const current =
      role === 'vision'
        ? { model: vision?.model, preferred: { name: vision?.connection ?? '' }, fallbacks: [] }
        : route(config, role);
    const reports = [...results.values()].filter(r => !host || r.entry.name === host);
    const pending = connections(manager.getConfig()).filter(
      c => !c.disabled && (!host || c.name === host) && !results.has(c.name)
    );
    const candidates =
      role === 'vision'
        ? reports.map(r => ({
            ...r,
            models: r.models.filter(m => m.capabilities?.images !== 'unsupported'),
          }))
        : reports;
    const rows: MenuRow[] = groupModels(candidates).map(([model, names]) => ({
      id: 'model:' + model,
      label:
        model +
        ' · ' +
        names.join(', ') +
        (current.model === model && names.includes(current.preferred.name) ? ' · current' : ''),
      open: () => choices(role, model, names),
    }));
    if (host)
      rows.push({
        id: 'manual',
        label: 'Enter exact model ID',
        open: () => field('Model ID', 'model-name', id => choices(role, id, [host])),
      });
    else {
      if (current.model)
        rows.unshift({
          id: 'current',
          label: 'Routing · ' + current.preferred.name + ' · ' + current.model,
          detail: current.fallbacks.map(c => c.name).join(' → ') || 'Pinned',
          open: () => choices(role, current.model!, [current.preferred.name]),
        });
      const routed = currentTarget(config, role);
      const levels = routed && levelsFor(routed.connection, routed.model);
      if (routed && levels?.length)
        rows.push({
          id: 'effort',
          label: 'Reasoning effort · ' + effortLabel(modelEffort(config, routed) ?? MODEL_DEFAULT_EFFORT),
          detail: 'Change only the effort for ' + routed.model,
          open: () => effortPage(routed, levels, effort => setEffort(registry, role, effort)),
        });
      if (role === 'vision' && vision)
        rows.push({
          id: 'native',
          label: 'Use primary model for images',
          after: { root: true },
          run: () => setVision(registry),
        });
      if (role === 'service' && manager.getConfig().service_model) rows.push(follow);
      rows.push({ id: 'manage', label: 'Manage connections', open: manage });
    }
    return {
      title: role === 'ally' ? 'Primary model' : role === 'vision' ? 'Vision model' : 'Background model',
      meta: pending.length ? 'Checking ' + pending.map(c => c.name).join(', ') + '…' : host,
      description:
        reports
          .filter(r => r.error)
          .map(r => r.entry.name + ' unavailable')
          .join(', ') ||
        (role === 'vision'
          ? 'Choose a model that accepts images. Some servers do not advertise vision support.'
          : 'Select a model to choose its connection.'),
      rows,
    };
  };

  const details = (c: Connection): MenuPage => {
    const rows: MenuRow[] = [];
    if (!c.disabled)
      rows.push(
        { id: 'models', label: 'Browse primary models', open: () => catalog('ally', c.name) },
        { id: 'service', label: 'Browse background models', open: () => catalog('service', c.name) },
        { id: 'vision', label: 'Browse vision models', open: () => catalog('vision', c.name) },
        { id: 'refresh', label: 'Test and refresh', run: () => check(c) }
      );
    rows.push(
      { id: 'edit', label: 'Edit connection', open: () => edit(c) },
      {
        ...save(c.name, { ...c, disabled: !c.disabled }),
        id: 'toggle',
        label: c.disabled ? 'Enable' : 'Disable',
        detail: 'Disabling removes this connection from backup lists.',
      },
      {
        id: 'remove',
        label: 'Remove…',
        danger: true,
        open: () => ({
          title: 'Remove ' + c.name + '?',
          rows: [{ id: 'cancel', label: 'Cancel', back: true }, save(c.name)],
        }),
      }
    );
    return {
      title: c.name,
      description: c.endpoint,
      meta: c.disabled ? 'Disabled' : status(results.get(c.name)),
      rows,
    };
  };

  const manage = (): MenuPage => ({
    title: 'Model connections',
    rows: [
      ...connections(manager.getConfig()).map((c, i) => ({
        id: 'host:' + c.name,
        label:
          c.name +
          ' · ' +
          c.provider +
          ' · ' +
          (c.disabled ? 'Disabled' : status(results.get(c.name))) +
          (i === 0 ? ' · primary' : ''),
        detail: (i === 0 ? 'Primary · ' : '') + c.endpoint,
        open: () => details(c),
      })),
      { id: 'add', label: '+ Add connection', open: () => edit() },
      { id: 'ally', label: 'Primary model and backups', open: () => catalog('ally') },
      { id: 'service', label: 'Background model and backups', open: () => catalog('service') },
      {
        id: 'vision',
        label: 'Vision model',
        detail: settings(manager.getConfig()).vision?.model ?? 'Use primary model',
        open: () => catalog('vision'),
      },
    ],
  });
  return (
    <ManagementMenu root={slot ? () => catalog(slot) : manage} initialRow={add ? 'add' : undefined} onClose={onClose} />
  );
}
