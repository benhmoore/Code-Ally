/**
 * ServiceRegistry unit tests
 *
 * Tests registration, cleanup at shutdown, and scoped registries
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  ServiceRegistry,
  ScopedServiceRegistryProxy,
} from '../ServiceRegistry.js';
import type { IService } from '@shared/index.js';

/** The registry holding the services of this suite, whose names and types ServiceMap does not have. */
interface TestRegistry {
  registerInstance(name: string, instance: unknown): this;
  registerSingleton(name: string, type: new (...args: any[]) => unknown, factory?: () => unknown, dependencies?: Record<string, string>): this;
  registerTransient(name: string, type: new (...args: any[]) => unknown): this;
  registerCleanup(name: string, cleanup: () => Promise<void>): void;
  get(name: string): any;
  getRequired(name: string): any;
  hasService(name: string): boolean;
  ensureServiceInitialized(name: string): Promise<void>;
  shutdown(): Promise<void>;
}

// Test service classes
class SimpleService {
  value = 'simple';
}

class ServiceImplementingIService implements IService {
  initialized = false;
  cleaned = false;

  async initialize(): Promise<void> {
    this.initialized = true;
  }

  async cleanup(): Promise<void> {
    this.cleaned = true;
  }
}

describe('ServiceRegistry', () => {
  let registry: TestRegistry;

  it('drains cleanup-only owners exactly once across aliases', async () => {
    const resource = { cleanup: vi.fn().mockResolvedValue(undefined) };
    registry.registerInstance('first', resource);
    registry.registerInstance('second', resource);
    await registry.shutdown();
    expect(resource.cleanup).toHaveBeenCalledOnce();
  });

  it('owns replaced resource cleanup through settlement before completing shutdown', async () => {
    let finish!: () => void;
    const old = { cleanup: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })) };
    registry.registerInstance('owner', old);
    registry.registerInstance('owner', null);
    await Promise.resolve();
    let settled = false;
    const shutdown = registry.shutdown().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await shutdown;
    expect(old.cleanup).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    // Create a fresh registry for each test
    ServiceRegistry['_instance'] = undefined;
    registry = ServiceRegistry.getInstance() as unknown as TestRegistry;
  });

  describe('singleton pattern', () => {
    it('should return the same instance', () => {
      const instance1 = ServiceRegistry.getInstance();
      const instance2 = ServiceRegistry.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe('registerInstance', () => {
    it('should register a direct instance', () => {
      const service = new SimpleService();
      registry.registerInstance('simple', service);

      const retrieved = registry.get('simple');
      expect(retrieved).toBe(service);
    });

    it('should support method chaining', () => {
      const service1 = new SimpleService();
      const service2 = new SimpleService();

      const result = registry
        .registerInstance('service1', service1)
        .registerInstance('service2', service2);

      expect(result).toBe(registry);
      expect(registry.hasService('service1')).toBe(true);
      expect(registry.hasService('service2')).toBe(true);
    });
  });

  describe('get', () => {
    it('should return null for non-existent services', () => {
      const service = registry.get('nonexistent');
      expect(service).toBe(null);
    });
  });

  describe('getRequired', () => {
    it('should return service if exists', () => {
      const service = new SimpleService();
      registry.registerInstance('simple', service);

      const retrieved = registry.getRequired('simple');
      expect(retrieved).toBe(service);
    });

    it('should throw if service not found', () => {
      expect(() => registry.getRequired('nonexistent')).toThrow();
    });
  });

  describe('hasService', () => {
    it('should return true for existing services', () => {
      registry.registerInstance('simple', new SimpleService());
      expect(registry.hasService('simple')).toBe(true);
    });

    it('should return false for non-existent services', () => {
      expect(registry.hasService('nonexistent')).toBe(false);
    });
  });

  describe('shutdown', () => {
    it('should call cleanup on IService implementations', async () => {
      const service = new ServiceImplementingIService();
      registry.registerInstance('service', service);

      await registry.shutdown();

      expect(service.cleaned).toBe(true);
    });

    it('should clear all services', async () => {
      registry.registerInstance('service1', new SimpleService());
      registry.registerInstance('service2', new SimpleService());

      await registry.shutdown();

      expect(registry.hasService('service1')).toBe(false);
      expect(registry.hasService('service2')).toBe(false);
    });

    it('retains failed cleanup and rejects rather than reporting success', async () => {
      const brokenService = {
        async initialize() {},
        async cleanup() {
          throw new Error('Cleanup failed');
        },
      };

      registry.registerInstance('broken', brokenService);
      const cleanup = vi.spyOn(brokenService, 'cleanup');
      const pending = registry.shutdown();
      await expect(pending).rejects.toThrow('Service registry cleanup failed');
      expect(registry.hasService('broken')).toBe(true);
      expect(registry.shutdown()).toBe(pending);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(() => registry.registerInstance('another', {})).toThrow('cleanup failed');
    });

    it('cleans aliased resource owners once and shares concurrent shutdown', async () => {
      const service = new ServiceImplementingIService();
      const cleanup = vi.spyOn(service, 'cleanup');
      registry.registerInstance('first', service);
      registry.registerInstance('second', service);
      const pending = registry.shutdown();
      expect(registry.shutdown()).toBe(pending);
      await pending;
      expect(cleanup).toHaveBeenCalledOnce();
    });

    it('does not forget slow cleanup or admit new resources during its drain', async () => {
      vi.useFakeTimers();
      let finish!: () => void;
      registry.registerCleanup('slow', () => new Promise<void>(resolve => { finish = resolve; }));
      let settled = false;
      const pending = registry.shutdown().then(() => { settled = true; });
      try {
        await vi.advanceTimersByTimeAsync(6000);
        expect(settled).toBe(false);
        expect(() => registry.registerCleanup('late', async () => {})).toThrow('shutting down');
        finish();
        await pending;
        expect(vi.getTimerCount()).toBe(0);
      } finally { finish?.(); vi.useRealTimers(); }
    });
  });

  describe('ScopedServiceRegistryProxy', () => {
    let baseRegistry: TestRegistry;
    let scopedRegistry: TestRegistry & { clear(): void };

    beforeEach(() => {
      baseRegistry = registry;
      scopedRegistry = new ScopedServiceRegistryProxy(ServiceRegistry.getInstance()) as unknown as TestRegistry & { clear(): void };
    });

    it('should register local overrides', () => {
      const service = new SimpleService();
      scopedRegistry.registerInstance('simple', service);

      expect(scopedRegistry.get('simple')).toBe(service);
    });

    it('should fall back to base registry', () => {
      const baseService = new SimpleService();
      baseRegistry.registerInstance('base', baseService);

      expect(scopedRegistry.get('base')).toBe(baseService);
    });

    it('should prioritize local overrides', () => {
      const baseService = new SimpleService();
      const scopedService = new SimpleService();
      scopedService.value = 'scoped';

      baseRegistry.registerInstance('simple', baseService);
      scopedRegistry.registerInstance('simple', scopedService);

      expect(scopedRegistry.get('simple')).toBe(scopedService);
      expect(baseRegistry.get('simple')).toBe(baseService);
    });
  });
});
