/** Choose a model of the one configured endpoint. With saved connections, models are chosen across all of them. */
import { switchModel } from '@agent/commands/ModelCommand.js';
import { nextFrom } from '@agent/commands/CommandResult.js';
import type { ModelRole } from '@config/modelConnections.js';
import { listProviderModels } from '@llm/ProviderAdapter.js';
import { page, type PageSource } from '../pages/page.js';
import { fileSize } from '../theme/format.js';
import { ROLE_NAMES, roleModelsPage } from './connections.js';
import type { SurfaceContext } from './context.js';

export function modelPage({ registry }: Pick<SurfaceContext, 'registry'>, role: ModelRole): PageSource {
  const manager = registry.getRequired('config_manager');
  if (role === 'vision' || manager.getConfig().model_connections) return roleModelsPage({ registry }, role);
  const command = `/model ${role === 'service' ? 'service ' : ''}<name>`;
  return page('models', async signal => {
    const config = manager.getConfig();
    const found = await listProviderModels(config, undefined, signal);
    if (found.error) throw new Error(`${config.endpoint} is unavailable (${found.error}). Check it with /config setup, or use ${command}.`);
    const current = role === 'service' ? config.service_model : config.model;
    return {
      kind: 'list',
      title: ROLE_NAMES[role],
      empty: `${found.supported ? 'The server has no models' : 'The server does not list its models'}. Use ${command} to name one.`,
      selected: current ?? undefined,
      rows: [...found.models].sort((a, b) => a.name.localeCompare(b.name)).map(({ name, size }) => ({
        id: name, label: name, meta: size ? fileSize(size) : undefined, current: name === current,
        run: { label: 'use', abortable: true, run: async (_, signal) =>
          nextFrom(await switchModel(registry, name, role, () => !signal.aborted), 'close') },
      })),
    };
  });
}
