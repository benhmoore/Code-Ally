import type { Config } from '../types/index.js';
import type { ServiceRegistry } from './ServiceRegistry.js';

/** Why a running conversation could not go on with these settings, if it could not. */
export function identityChangeBlock(registry: ServiceRegistry, updates: Partial<Config>): string | null {
  return registry.get('agent')?.getModelIdentityChangeBlock(updates)
    ?? registry.get('agent_pool')?.getModelIdentityChangeBlock(updates)
    ?? null;
}
