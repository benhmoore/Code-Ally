/** Wire the same model-switch transaction into commands and terminal selection. */
import { applyRuntimeConfigUpdates } from './RuntimeConfigSync.js';
import type { ServiceRegistry } from './ServiceRegistry.js';
import { ModelConfigCoordinator } from './ModelConfigCoordinator.js';
import { identityChangeBlock } from './modelIdentity.js';

export function createModelConfigCoordinator(registry: ServiceRegistry): ModelConfigCoordinator {
  return new ModelConfigCoordinator({
    getConfigManager: () => registry.get('config_manager'),
    applyRuntimeConfig: updates => {
      applyRuntimeConfigUpdates(registry, updates);
    },
    validatePrimaryModelSwitch: (model, updates) => identityChangeBlock(registry, updates ?? { model }),
  });
}
