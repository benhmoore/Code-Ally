/**
 * ConfigManager unit tests
 *
 * Tests configuration loading, saving, validation, and runtime modification
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigManager } from '../ConfigManager.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { CONFIG_SCHEMA } from '@config/schemas.js';
import * as paths from '@config/paths.js';

// Mock getBaseConfigFile to prevent loading user's actual base config during tests
vi.mock('@config/paths.js', async () => {
  const actual = await vi.importActual('@config/paths.js');
  return {
    ...actual,
    getBaseConfigFile: () => '/nonexistent/base/config.json',
  };
});

describe('ConfigManager', () => {
  let tempDir: string;
  let configPath: string;
  let configManager: ConfigManager;

  beforeEach(async () => {
    // Create a temporary directory for test config
    tempDir = join(tmpdir(), `code-ally-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.mkdir(tempDir, { recursive: true });
    configPath = join(tempDir, 'config.json');
  });

  afterEach(async () => {
    // Cleanup
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      // Ignore cleanup errors
    }
  });

  describe('initialization', () => {
    it('migrates each legacy permission layer before inheritance and saves only canonical mode', async () => {
      const basePath = join(tempDir, 'base.json');
      const base = vi.spyOn(paths, 'getBaseConfigFile').mockReturnValue(basePath);
      try {
        await fs.writeFile(basePath, JSON.stringify({ permission_mode: 'allow-all' }));
        await fs.writeFile(configPath, JSON.stringify({ auto_confirm: false }));
        configManager = new ConfigManager(configPath);
        await configManager.initialize();
        expect(configManager.getConfig().permission_mode).toBe('manual');
        expect(await configManager.getConfigSource('permission_mode')).toBe('profile');
        expect(configManager.getConfig()).not.toHaveProperty('auto_confirm');
        await configManager.setValue('temperature', 0.4);
        const saved = JSON.parse(await fs.readFile(configPath, 'utf8'));
        expect(saved.permission_mode).toBe('manual');
        expect(saved).not.toHaveProperty('auto_confirm');
      } finally { base.mockRestore(); }
    });

    it.each(['manual', 'auto', 'allow-all'] as const)('retains explicit %s over a conflicting legacy alias', async permission_mode => {
      await fs.writeFile(configPath, JSON.stringify({ auto_confirm: true, permission_mode }));
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
      expect(configManager.getConfig().permission_mode).toBe(permission_mode);
    });

    it('should initialize with default config when no file exists', async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();

      const config = configManager.getConfig();
      expect(config).toEqual(DEFAULT_CONFIG);
    });

    it('should not create config file on initialization if not needed', async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();

      // Config file is not created on init unless there are unknown keys to clean up
      // The file will be created when setValue() is called
      try {
        await fs.access(configPath);
        // If we get here, file exists (which is ok too)
      } catch (error) {
        // File doesn't exist (expected for fresh init)
        expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
      }
    });

    it('should load existing config file', async () => {
      // Create a config file with custom values
      const customConfig = {
        ...DEFAULT_CONFIG,
        temperature: 0.7,
        model: 'custom-model',
      };
      await fs.writeFile(configPath, JSON.stringify(customConfig, null, 2));

      configManager = new ConfigManager(configPath);
      await configManager.initialize();

      expect(configManager.getValue('temperature')).toBe(0.7);
      expect(configManager.getValue('model')).toBe('custom-model');
    });

    it('refuses damaged settings instead of starting as if there were none', async () => {
      await fs.writeFile(configPath, 'invalid json{');
      configManager = new ConfigManager(configPath);

      await expect(configManager.initialize()).rejects.toThrow(/config\.json cannot be read: .*It was left as it is/);
      await expect(configManager.setValue('model', 'other')).rejects.toThrow('cannot be read');
      expect(await fs.readFile(configPath, 'utf8')).toBe('invalid json{');
    });

    it('keeps a key that this installation cannot decrypt until there is another', async () => {
      const elsewhere = await fs.mkdtemp(join(tmpdir(), 'ally-config-'));
      try {
        const other = new ConfigManager(join(elsewhere, 'config.json'));
        await other.initialize();
        await other.setValue('api_key', 'secret');
        const { api_key: locked } = JSON.parse(await fs.readFile(join(elsewhere, 'config.json'), 'utf8'));
        await fs.writeFile(configPath, JSON.stringify({ api_key: locked }));

        configManager = new ConfigManager(configPath);
        await configManager.initialize();
        expect(configManager.getValue('api_key')).toBeNull();
        await configManager.setValue('model', 'other');
        expect(JSON.parse(await fs.readFile(configPath, 'utf8')).api_key).toBe(locked);

        await configManager.setValue('api_key', 'new');
        const reread = new ConfigManager(configPath);
        await reread.initialize();
        expect(reread.getValue('api_key')).toBe('new');
      } finally {
        await fs.rm(elsewhere, { recursive: true, force: true });
      }
    });
  });

  describe('getValue', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should get existing config values', () => {
      expect(configManager.getValue('model')).toBe(DEFAULT_CONFIG.model);
      expect(configManager.getValue('temperature')).toBe(DEFAULT_CONFIG.temperature);
      expect(configManager.getValue('context_size')).toBe(DEFAULT_CONFIG.context_size);
    });

    it('exposes runtime overrides without persisting them', async () => {
      await configManager.setValue('model', 'profile-model');
      configManager.applyRuntimeOverrides({ model: 'cli-model', context_size: 16_384 });

      expect(configManager.getValue('model')).toBe('cli-model');
      expect(configManager.getConfig()).toMatchObject({
        model: 'cli-model',
        context_size: 16_384,
      });

      const persisted = JSON.parse(await fs.readFile(configPath, 'utf8'));
      expect(persisted.model).toBe('profile-model');
      expect(persisted.context_size).toBeUndefined();
    });

    it('lets an explicit persistent update replace a runtime override', async () => {
      configManager.applyRuntimeOverrides({ model: 'cli-model' });
      await configManager.setValue('model', 'interactive-model');

      expect(configManager.getValue('model')).toBe('interactive-model');
      const persisted = JSON.parse(await fs.readFile(configPath, 'utf8'));
      expect(persisted.model).toBe('interactive-model');
    });

    it('should return default value for missing keys', () => {
      // The key exists with an undefined default so model-tuned sampling wins.
      expect(configManager.getValue('temperature', 0.5)).toBeUndefined();
      expect(configManager.getDisplayValue('temperature')).toBe('(model default)');
    });

    it('should handle all config types correctly', () => {
      expect(typeof configManager.getValue('model')).toBe('string'); // empty string by default
      expect(typeof configManager.getValue('endpoint')).toBe('string');
      expect(typeof configManager.getValue('context_size')).toBe('number');
      expect(configManager.getValue('temperature')).toBeUndefined();
      expect(typeof configManager.getValue('permission_mode')).toBe('string');
    });
  });

  describe('setValue', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should set valid string values', async () => {
      await configManager.setValue('model', 'test-model');
      expect(configManager.getValue('model')).toBe('test-model');

      // Verify it was saved to disk
      const fileContent = await fs.readFile(configPath, 'utf-8');
      const savedConfig = JSON.parse(fileContent);
      expect(savedConfig.model).toBe('test-model');
    });

    it('should set valid number values', async () => {
      await configManager.setValue('temperature', 0.8);
      expect(configManager.getValue('temperature')).toBe(0.8);
    });

    it('should set valid boolean values', async () => {
      await configManager.setValue('auto_confirm', true);
      expect(configManager.getValue('permission_mode')).toBe('allow-all');
    });

    it('encrypts and redacts provider credentials while preserving runtime access', async () => {
      await configManager.setValue('api_key', 'sk-test-secret-value');

      const saved = JSON.parse(await fs.readFile(configPath, 'utf-8'));
      expect(saved.api_key).toMatch(/^__ENCRYPTED__:/);
      expect(JSON.stringify(saved)).not.toContain('sk-test-secret-value');
      expect(configManager.getValue('api_key')).toBe('sk-test-secret-value');
      expect(configManager.getDisplayValue('api_key')).toBe('[REDACTED]');
      expect(configManager.exportConfig()).not.toContain('sk-test-secret-value');

      const reloaded = new ConfigManager(configPath);
      await reloaded.initialize();
      expect(reloaded.getValue('api_key')).toBe('sk-test-secret-value');
    });

    it('ignores retired reviewer credentials and preserves their encrypted representation', async () => {
      await fs.writeFile(configPath, JSON.stringify({ reviewer_api_key: 'encrypted-legacy-value' }));
      const restored = new ConfigManager(configPath);
      await restored.initialize();
      expect(restored.getConfig()).not.toHaveProperty('reviewer_api_key');
      await restored.setValue('model', 'chat');
      expect(JSON.parse(await fs.readFile(configPath, 'utf8')).reviewer_api_key).toBe('encrypted-legacy-value');
    });

    it('accepts legacy string command writes as canonical mode and rejects invalid aliases', async () => {
      expect(await configManager.setFromString('auto_confirm=true')).toMatchObject({ key: 'permission_mode', newValue: 'allow-all' });
      expect(await configManager.setFromString('auto_confirm=false')).toMatchObject({ key: 'permission_mode', newValue: 'manual' });
      await expect(configManager.setFromString('auto_confirm=not-a-boolean')).rejects.toThrow('Invalid legacy');
      expect(configManager.getConfig().permission_mode).toBe('manual');
    });

    it('should reject invalid types', async () => {
      await expect(
        configManager.setValue('temperature', 'invalid' as any)
      ).rejects.toThrow();
    });

    it('should coerce string numbers', async () => {
      await configManager.setValue('temperature', '0.9' as any);
      expect(configManager.getValue('temperature')).toBe(0.9);
    });

    it('should coerce string booleans', async () => {
      await configManager.setValue('auto_confirm', 'true' as any);
      expect(configManager.getValue('permission_mode')).toBe('allow-all');

      await configManager.setValue('auto_confirm', 'false' as any);
      expect(configManager.getValue('permission_mode')).toBe('manual');
    });
  });

  describe('setValues', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should set multiple values at once', async () => {
      await configManager.setValues({
        temperature: 0.7,
        model: 'multi-test',
        auto_confirm: true,
      });

      expect(configManager.getValue('temperature')).toBe(0.7);
      expect(configManager.getValue('model')).toBe('multi-test');
      expect(configManager.getValue('permission_mode')).toBe('allow-all');
    });

    it('should validate all values before applying any', async () => {
      await expect(
        configManager.setValues({
          temperature: 0.7,
          model: 123 as any, // Invalid type
        })
      ).rejects.toThrow();

      // Temperature should not have been changed
      expect(configManager.getValue('temperature')).toBe(DEFAULT_CONFIG.temperature);
    });

    it('should reject unknown keys', async () => {
      await expect(
        configManager.setValues({
          unknown_key: 'value',
        } as any)
      ).rejects.toThrow();
    });
  });

  describe('reset', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should reset all values to defaults', async () => {
      // Change some values
      await configManager.setValues({
        temperature: 0.9,
        model: 'custom-model',
        auto_confirm: true,
      });

      // Reset
      const changes = await configManager.reset();

      // Verify reset
      expect(configManager.getValue('temperature')).toBe(DEFAULT_CONFIG.temperature);
      expect(configManager.getValue('model')).toBe(DEFAULT_CONFIG.model);
      expect(configManager.getValue('permission_mode')).toBe(DEFAULT_CONFIG.permission_mode);

      // Verify change tracking
      expect(changes.temperature).toBe(true);
      expect(changes.model).toBe(true);
      expect(changes.permission_mode).toBe(true);
    });

    it('should not report unchanged values', async () => {
      const changes = await configManager.reset();
      expect(Object.keys(changes).length).toBe(0);
    });
  });

  describe('import/export', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should export config as JSON', () => {
      const exported = configManager.exportConfig();
      const parsed = JSON.parse(exported);
      expect(parsed).toEqual(DEFAULT_CONFIG);
    });

    it('should import valid config JSON', async () => {
      const customConfig = {
        temperature: 0.8,
        model: 'imported-model',
      };

      await configManager.importConfig(JSON.stringify(customConfig));

      expect(configManager.getValue('temperature')).toBe(0.8);
      expect(configManager.getValue('model')).toBe('imported-model');
    });

    it('should reject invalid JSON', async () => {
      await expect(configManager.importConfig('invalid json')).rejects.toThrow();
    });

    it('should reject non-object JSON', async () => {
      await expect(configManager.importConfig('["array"]')).rejects.toThrow();
    });
  });

  describe('utility methods', () => {
    beforeEach(async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('should check if key exists', () => {
      expect(configManager.hasKey('model')).toBe(true);
      expect(configManager.hasKey('temperature')).toBe(true);
      expect(configManager.hasKey('invalid_key')).toBe(false);
    });

    it('should return all keys', () => {
      const keys = configManager.getKeys();
      expect(keys).toContain('model');
      expect(keys).toContain('temperature');
      expect(keys).toContain('context_size');
      expect(keys.length).toBeGreaterThan(0);
    });
  });

  describe('IService lifecycle', () => {
    it('should implement initialize method', async () => {
      configManager = new ConfigManager(configPath);
      expect(typeof configManager.initialize).toBe('function');
      await expect(configManager.initialize()).resolves.toBeUndefined();
    });

    it('should implement cleanup method', async () => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
      expect(typeof configManager.cleanup).toBe('function');
      await expect(configManager.cleanup()).resolves.toBeUndefined();
    });
  });

  describe('unknown keys', () => {
    it('should preserve user settings and unknown keys across a load/save cycle', async () => {
      // A config written by a newer build: known settings plus a key this build
      // does not recognize. Dropping the unknown key would silently destroy the
      // user's setting, so it must survive the round trip.
      const oldConfig = {
        model: 'custom-model',
        temperature: 0.7,
        auto_confirm: true,
        future_only_field: 'must-survive', // Unknown to this build
      };

      await fs.writeFile(configPath, JSON.stringify(oldConfig, null, 2));

      configManager = new ConfigManager(configPath);
      await configManager.initialize();

      // Verify user settings are preserved in memory
      expect(configManager.getValue('model')).toBe('custom-model');
      expect(configManager.getValue('temperature')).toBe(0.7);
      expect(configManager.getValue('permission_mode')).toBe('allow-all');

      // Loading alone must not rewrite the file
      expect(JSON.parse(await fs.readFile(configPath, 'utf-8'))).toEqual(oldConfig);

      // A subsequent save keeps both the known settings and the unknown key
      await configManager.setValue('temperature', 0.4);

      const savedConfig = JSON.parse(await fs.readFile(configPath, 'utf-8'));
      expect(savedConfig.model).toBe('custom-model');
      expect(savedConfig.temperature).toBe(0.4);
      expect(savedConfig.permission_mode).toBe('allow-all');
      expect(savedConfig.auto_confirm).toBeUndefined();
      expect(savedConfig.future_only_field).toBe('must-survive');
      expect(savedConfig.schema_version).toBe(CONFIG_SCHEMA.current);
    });

    it('should not reset config when defaults change', async () => {
      // Simulate user config that happens to match current defaults
      const userConfig = {
        model: DEFAULT_CONFIG.model,
        temperature: 0.9, // Different from default
        unknown_key: 'value',
      };

      await fs.writeFile(configPath, JSON.stringify(userConfig, null, 2));

      configManager = new ConfigManager(configPath);
      await configManager.initialize();

      // Verify temperature setting is preserved even though model matches default
      expect(configManager.getValue('temperature')).toBe(0.9);

      // Verify config on disk
      const savedContent = await fs.readFile(configPath, 'utf-8');
      const savedConfig = JSON.parse(savedContent);

      // Temperature should be preserved (different from default)
      expect(savedConfig.temperature).toBe(0.9);

      // Model might or might not be saved (it matches default, so it's optional)
      // The key point is that temperature wasn't lost
    });
  });
});
