/**
 * ServiceRegistry - The application's services by name, and their cleanup at shutdown
 */

import type { ServiceMap, ServiceName } from './ServiceMap.js';
import { logger } from './Logger.js';

/**
 * Warn about slow cleanup without inventing resource settlement.
 */
const CLEANUP_WARNING_MS = 5000;

export class ServiceRegistry {
  private static _instance?: ServiceRegistry;

  private _services: Map<string, unknown>;

  /**
   * Ad-hoc cleanup functions registered by services or subsystems.
   * Called during shutdown and awaited through actual settlement.
   */
  private _cleanupFns: Map<string, () => Promise<void>> = new Map();
  private shutdownPromise?: Promise<void>;
  private readonly retiredCleanup = new Set<Promise<void>>();
  private readonly retiredFailures: unknown[] = [];

  private constructor() {
    this._services = new Map();
  }

  /**
   * Get the singleton instance of the service registry
   */
  static getInstance(): ServiceRegistry {
    if (!ServiceRegistry._instance) {
      ServiceRegistry._instance = new ServiceRegistry();
    }
    return ServiceRegistry._instance;
  }

  /**
   * Register an existing instance as a singleton
   */
  registerInstance<K extends ServiceName>(name: K, instance: ServiceMap[K]): this {
    this.assertRegistrationOpen();
    const previous = this._services.get(name);
    this._services.set(name, instance);
    if (previous && previous !== instance && ![...this._services.values()].includes(previous)
      && typeof (previous as { cleanup?: unknown }).cleanup === 'function') {
      const resource = previous as { cleanup: () => Promise<void> };
      const operation = Promise.resolve().then(() => resource.cleanup());
      this.retiredCleanup.add(operation);
      void operation.then(() => this.retiredCleanup.delete(operation), error => {
        this.retiredCleanup.delete(operation);
        this.retiredFailures.push(error);
        logger.error(`Error cleaning replaced service '${name}':`, error);
      });
    }
    return this;
  }

  /** Get a service by name, or null when there is none. */
  get<K extends ServiceName>(name: K): ServiceMap[K] | null {
    return (this._services.get(name) as ServiceMap[K] | undefined) ?? null;
  }

  /**
   * Get a required service (throws if not found)
   */
  getRequired<K extends ServiceName>(name: K): NonNullable<ServiceMap[K]> {
    const service = this.get(name);
    if (!service) {
      throw new Error(`Required service '${name}' not found in registry`);
    }
    return service as NonNullable<ServiceMap[K]>;
  }

  /**
   * Check if a service exists in the registry
   */
  hasService(name: ServiceName): boolean {
    return this._services.has(name);
  }

  /**
   * Register an ad-hoc cleanup function that will be called during shutdown.
   * Returns an unregister function. Use this for resources that aren't full
   * IService implementations (e.g., MCP connections, file watchers, timers).
   */
  registerCleanup(label: string, fn: () => Promise<void>): () => void {
    this.assertRegistrationOpen();
    this._cleanupFns.set(label, fn);
    return () => { this._cleanupFns.delete(label); };
  }

  /**
   * Shutdown all services and cleanup resources.
   * Keep ownership until every cleanup settles. Failures remain observable;
   * concurrent callers share one drain, and slow work is warned about, not detached.
   */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= Promise.resolve().then(() => this.drainResources());
    return this.shutdownPromise;
  }

  private assertRegistrationOpen(): void {
    if (this.shutdownPromise) throw new Error('Service registry is shutting down or cleanup failed');
  }

  private async drainResources(): Promise<void> {
    await Promise.allSettled(this.retiredCleanup);
    const cleanup = async (label: string, fn: () => Promise<void>): Promise<void> => {
      const timer = setTimeout(() => {
        logger.warn(`Cleanup still pending for ${label} after ${CLEANUP_WARNING_MS}ms`);
      }, CLEANUP_WARNING_MS);
      try { await fn(); }
      catch (cause) { throw new Error(`Error cleaning up ${label}`, { cause }); }
      finally { clearTimeout(timer); }
    };

    const cleanupPromises: Promise<void>[] = [];
    // One instance may be registered under several names.
    const cleaned = new Set<unknown>();
    for (const [name, instance] of this._services) {
      if (cleaned.has(instance) || typeof (instance as { cleanup?: unknown } | null)?.cleanup !== 'function') continue;
      cleaned.add(instance);
      cleanupPromises.push(cleanup(`service:${name}`, async () => (instance as { cleanup: () => Promise<void> }).cleanup()));
    }

    // Cleanup ad-hoc registered functions
    for (const [label, fn] of this._cleanupFns.entries()) {
      cleanupPromises.push(cleanup(`cleanup:${label}`, fn));
    }

    const results = await Promise.allSettled(cleanupPromises);
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length || this.retiredFailures.length) {
      throw new AggregateError([...failures.map(result => result.reason), ...this.retiredFailures], 'Service registry cleanup failed');
    }

    // Clear all registrations
    this._services.clear();
    this._cleanupFns.clear();
    // A fully drained container may be explicitly populated again. Failed
    // cleanup remains latched: retrying arbitrary cleanup effects is unsafe.
    this.shutdownPromise = undefined;
  }
}

/**
 * Scoped service registry proxy for isolated contexts (e.g., sub-agents)
 *
 * Provides a scoped view over the global registry with local overrides.
 * Reads fall back to the base registry when no local override exists.
 */
export class ScopedServiceRegistryProxy {
  private _overrides: Map<string, unknown>;

  constructor(private _base: Pick<ServiceRegistry, 'get'>) {
    this._overrides = new Map();
  }

  /**
   * Register an instance in the scoped context
   */
  registerInstance<K extends ServiceName>(name: K, instance: ServiceMap[K]): this {
    this._overrides.set(name, instance);
    return this;
  }

  /**
   * Get a service (checks overrides first, then base registry)
   */
  get<K extends ServiceName>(name: K): ServiceMap[K] | null {
    if (this._overrides.has(name)) {
      return this._overrides.get(name) as ServiceMap[K];
    }
    return this._base.get(name);
  }
}
