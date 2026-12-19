/** Wire the same model-switch transaction into commands and terminal selection. */
import type { Agent } from '../agent/Agent.js';
import { applyRuntimeConfigUpdates } from './RuntimeConfigSync.js';
import type { ServiceRegistry } from './ServiceRegistry.js';
import { ModelConfigCoordinator } from './ModelConfigCoordinator.js';

export function createModelConfigCoordinator(
  registry: ServiceRegistry,
  agent: Agent | null = registry.get('agent')
): ModelConfigCoordinator {
  return new ModelConfigCoordinator({
    getConfigManager: () => registry.get('config_manager'),
    applyRuntimeConfig: updates => {
      applyRuntimeConfigUpdates(registry, updates);
    },
    validatePrimaryModelSwitch: (model, updates) =>
      agent?.getModelIdentityChangeBlock(updates ?? { model }) ??
      registry.get('agent_pool')?.getModelIdentityChangeBlock(updates ?? { model }) ??
      null,
  });
}
