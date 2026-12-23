/**
 * Tests for ModelConfigCoordinator - the model switching and runtime config
 * logic extracted from useActivitySubscriptions.
 *
 * A switch writes to the user's persisted config and re-points the live model
 * clients, so the tests pin down what is persisted, in what order the live
 * services are told, and what the user is (and isn't) told on each failure.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ModelConfigCoordinator } from '../ModelConfigCoordinator.js';
import type { ModelConfigManager, ModelCapabilities, ModelCapabilityProbe } from '../ModelConfigCoordinator.js';

function makeCapabilities(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return { supportsTools: true, supportsImages: true, fromCache: false, ...overrides };
}

function makeConfigManager(
  overrides: Partial<ModelConfigManager> = {}
): ModelConfigManager & { setValue: ReturnType<typeof vi.fn> } {
  return {
    getConfig: () => ({ endpoint: 'http://host:1234' }) as ReturnType<ModelConfigManager['getConfig']>,
    setValue: vi.fn(async () => {}),
    ...overrides,
  } as ModelConfigManager & { setValue: ReturnType<typeof vi.fn> };
}

function makeCoordinator(
  configManager: ModelConfigManager | null,
  probe: ModelCapabilityProbe = vi.fn(async () => makeCapabilities())
) {
  const applyRuntimeConfig = vi.fn();
  const coordinator = new ModelConfigCoordinator({
    getConfigManager: () => configManager,
    applyRuntimeConfig,
    testModelCapabilities: probe,
  });
  return { coordinator, applyRuntimeConfig, probe };
}

describe('ModelConfigCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('resolveModelSlot', () => {
    it('prefers the slot named by the response', () => {
      const { coordinator } = makeCoordinator(makeConfigManager());
      expect(coordinator.resolveModelSlot('service', 'ally')).toBe('service');
    });

    it('falls back to the still-open request when the response omits it', () => {
      const { coordinator } = makeCoordinator(makeConfigManager());
      expect(coordinator.resolveModelSlot(undefined, 'service')).toBe('service');
    });

    it('defaults to the ally slot with neither present', () => {
      const { coordinator } = makeCoordinator(makeConfigManager());
      expect(coordinator.resolveModelSlot(undefined, undefined)).toBe('ally');
    });

    it('treats an unrecognized slot name as the ally slot', () => {
      const { coordinator } = makeCoordinator(makeConfigManager());
      expect(coordinator.resolveModelSlot('nonsense')).toBe('ally');
    });
  });

  describe('switchModel', () => {
    it('does not persist a late probe from a superseded selection', async () => {
      let finishOld!: (value: ModelCapabilities) => void;
      const config = makeConfigManager();
      const probe = vi.fn((_endpoint: string, model: string) =>
        model === 'old'
          ? new Promise<ModelCapabilities>(resolve => {
              finishOld = resolve;
            })
          : Promise.resolve(makeCapabilities())
      );
      const { coordinator, applyRuntimeConfig } = makeCoordinator(config, probe);
      const old = coordinator.switchModel('old', 'ally');
      await coordinator.switchModel('new', 'ally');
      finishOld(makeCapabilities());
      expect((await old).status).toBe('superseded');
      expect(config.setValue).toHaveBeenCalledExactlyOnceWith('model', 'new');
      expect(applyRuntimeConfig).toHaveBeenCalledExactlyOnceWith({ model: 'new' });
    });

    it('serializes admitted writes across coordinator instances sharing one config owner', async () => {
      let finishOld!: () => void;
      let persisted = '';
      const config = makeConfigManager({
        setValue: vi.fn(async (_key, model) => {
          if (model === 'old')
            await new Promise<void>(resolve => {
              finishOld = resolve;
            });
          persisted = model;
        }),
      });
      const first = makeCoordinator(config);
      const second = makeCoordinator(config);
      const old = first.coordinator.switchModel('old', 'ally');
      await vi.waitFor(() => expect(finishOld).toBeDefined());
      const newer = second.coordinator.switchModel('new', 'ally');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(config.setValue).toHaveBeenCalledTimes(1);
      finishOld();
      await Promise.all([old, newer]);
      expect(persisted).toBe('new');
      expect(second.applyRuntimeConfig).toHaveBeenLastCalledWith({ model: 'new' });
    });

    it('distinguishes a persisted selection from failed runtime activation', async () => {
      const manager = makeConfigManager();
      const coordinator = new ModelConfigCoordinator({
        getConfigManager: () => manager,
        testModelCapabilities: async () => makeCapabilities(),
        applyRuntimeConfig: () => {
          throw new Error('active client unavailable');
        },
      });
      const outcome = await coordinator.switchModel('saved-model', 'ally');
      expect(manager.setValue).toHaveBeenCalledExactlyOnceWith('model', 'saved-model');
      expect(outcome.status).toBe('error');
      expect(outcome.configUpdate).toEqual({ model: 'saved-model' });
      expect(outcome.messages.join(' ')).toContain('Model saved, but could not be applied');
    });

    it('probes, persists and syncs the primary model', async () => {
      const configManager = makeConfigManager();
      const probe = vi.fn(async () => makeCapabilities());
      const { coordinator, applyRuntimeConfig } = makeCoordinator(configManager, probe);

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(probe).toHaveBeenCalledWith('http://host:1234', 'llama3');
      expect(configManager.setValue).toHaveBeenCalledWith('model', 'llama3');
      expect(applyRuntimeConfig).toHaveBeenCalledWith({ model: 'llama3' });
      expect(outcome).toEqual({
        status: 'switched',
        configUpdate: { model: 'llama3' },
        confirmation: 'Primary model set to llama3',
        messages: ['Primary model changed to: llama3\nSaved to profile and applied to subsequent requests.'],
      });
    });

    it('keeps unverified tool support visible after switching', async () => {
      const { coordinator } = makeCoordinator(makeConfigManager(), async () =>
        makeCapabilities({ toolsVerified: false })
      );
      const outcome = await coordinator.switchModel('llama3', 'ally');
      expect(outcome.confirmation).toBeUndefined();
      expect(outcome.messages.join(' ')).toContain('Tool support is unverified');
    });

    it('writes the service slot to its own config key', async () => {
      const configManager = makeConfigManager();
      const { coordinator, applyRuntimeConfig } = makeCoordinator(configManager);

      const outcome = await coordinator.switchModel('small', 'service');

      expect(configManager.setValue).toHaveBeenCalledWith('service_model', 'small');
      expect(applyRuntimeConfig).toHaveBeenCalledWith({ service_model: 'small' });
      expect(outcome.messages).toEqual([
        'Background model changed to: small\nSaved to profile and applied to subsequent requests.',
      ]);
    });

    it('persists before syncing the live services', async () => {
      const order: string[] = [];
      const configManager = makeConfigManager({
        setValue: vi.fn(async () => {
          order.push('persist');
        }),
      });
      const coordinator = new ModelConfigCoordinator({
        getConfigManager: () => configManager,
        applyRuntimeConfig: () => order.push('sync'),
        testModelCapabilities: async () => makeCapabilities(),
      });

      await coordinator.switchModel('llama3', 'ally');

      expect(order).toEqual(['persist', 'sync']);
    });

    it('annotates a cached probe and missing image support', async () => {
      const { coordinator } = makeCoordinator(makeConfigManager(), async () =>
        makeCapabilities({ fromCache: true, supportsImages: false })
      );

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(outcome.messages).toEqual([
        'Primary model changed to: llama3 (cached) (no image support)\nSaved to profile and applied to subsequent requests.',
      ]);
    });

    it('falls back to the default endpoint when none is configured', async () => {
      const probe = vi.fn(async () => makeCapabilities());
      const { coordinator } = makeCoordinator(
        makeConfigManager({
          getConfig: () => ({ endpoint: '' }) as ReturnType<ModelConfigManager['getConfig']>,
        }),
        probe
      );

      await coordinator.switchModel('llama3', 'ally');

      expect(probe).toHaveBeenCalledWith('http://localhost:11434', 'llama3');
    });

    it('refuses a tool-less model for the ally slot without persisting it', async () => {
      const configManager = makeConfigManager();
      const { coordinator, applyRuntimeConfig } = makeCoordinator(configManager, async () =>
        makeCapabilities({ supportsTools: false })
      );

      const outcome = await coordinator.switchModel('toyllm', 'ally');

      expect(outcome.status).toBe('unsupported');
      expect(outcome.configUpdate).toBeUndefined();
      expect(outcome.messages).toEqual([
        "Model 'toyllm' does not support tools. Choose another model with /model, or use /model service toyllm for background work.",
      ]);
      expect(configManager.setValue).not.toHaveBeenCalled();
      expect(applyRuntimeConfig).not.toHaveBeenCalled();
    });

    // The tool requirement applies to the ally slot only; background work
    // (titles, idle messages) never calls tools.
    it('accepts a tool-less model for the service slot', async () => {
      const configManager = makeConfigManager();
      const { coordinator } = makeCoordinator(configManager, async () => makeCapabilities({ supportsTools: false }));

      const outcome = await coordinator.switchModel('toyllm', 'service');

      expect(outcome.status).toBe('switched');
      expect(configManager.setValue).toHaveBeenCalledWith('service_model', 'toyllm');
    });

    // A missing ConfigManager is silent - the picker just closes. It gets its
    // own status so the oddity stays visible to callers.
    it('gives setup guidance when configuration is unavailable', async () => {
      const { coordinator, applyRuntimeConfig } = makeCoordinator(null);

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(outcome).toEqual({ status: 'unavailable', messages: ['Configuration unavailable. Run /config setup.'] });
      expect(applyRuntimeConfig).not.toHaveBeenCalled();
    });

    it('reports a failed probe', async () => {
      const { coordinator, applyRuntimeConfig } = makeCoordinator(makeConfigManager(), async () => {
        throw new Error('endpoint unreachable');
      });

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(outcome).toEqual({
        status: 'error',
        messages: [
          'Error changing model: endpoint unreachable\nCheck the connection with /config setup, then retry /model.',
        ],
      });
      expect(applyRuntimeConfig).not.toHaveBeenCalled();
    });

    it('reports a failed write without syncing the live services', async () => {
      const configManager = makeConfigManager({
        setValue: vi.fn(async () => {
          throw new Error('config is read-only');
        }),
      });
      const { coordinator, applyRuntimeConfig } = makeCoordinator(configManager);

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(outcome.status).toBe('error');
      expect(outcome.messages).toEqual([
        'Error changing model: config is read-only\nCheck the configuration file permissions, then retry /model.',
      ]);
      expect(applyRuntimeConfig).not.toHaveBeenCalled();
    });

    it('describes a non-Error rejection', async () => {
      const { coordinator } = makeCoordinator(makeConfigManager(), async () => {
        throw 'boom';
      });

      const outcome = await coordinator.switchModel('llama3', 'ally');

      expect(outcome.messages).toEqual([
        'Error changing model: Unknown error\nCheck the connection with /config setup, then retry /model.',
      ]);
    });
  });
});
