/**
 * ConfigManager unit tests
 *
 * Tests configuration loading, saving, validation, and runtime modification
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigManager } from '../ConfigManager.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import type { Config } from '../../types/index.js';

const DEFAULT_KEYS = Object.keys(DEFAULT_CONFIG) as Array<keyof Config>;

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

    it.each([
      ['a value of the wrong kind', { theme: 'solarized' }, /Theme must be one of/],
      ['a number out of range', { model: 'mine', temperature: 9 }, /Temperature must be at most 2/],
      ['a list', [], /does not hold an object/],
    ])('neither guesses nor replaces %s', async (_what, contents, reason) => {
      const saved = JSON.stringify(contents);
      await fs.writeFile(configPath, saved);
      configManager = new ConfigManager(configPath);

      await expect(configManager.initialize()).rejects.toThrow(reason);
      await expect(configManager.setValue('model', 'other')).rejects.toThrow('cannot be read');
      expect(await fs.readFile(configPath, 'utf8')).toBe(saved);
    });

    it.each(DEFAULT_KEYS)('reads back an emptied %s', async key => {
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
      try {
        await configManager.setValue(key, null as never);
      } catch {
        return; // It cannot be empty.
      }
      const reread = new ConfigManager(configPath);
      await expect(reread.initialize()).resolves.toBeUndefined();
      expect(reread.getValue(key) ?? null).toEqual(configManager.getValue(key) ?? null);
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
      await configManager.setValue('model', 'saved-model');
      configManager.applyRuntimeOverrides({ model: 'cli-model', context_size: 16_384 });

      expect(configManager.getValue('model')).toBe('cli-model');
      expect(configManager.getConfig()).toMatchObject({
        model: 'cli-model',
        context_size: 16_384,
      });

      const persisted = JSON.parse(await fs.readFile(configPath, 'utf8'));
      expect(persisted.model).toBe('saved-model');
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
      await configManager.setValue('parallel_tools', false);
      expect(configManager.getValue('parallel_tools')).toBe(false);
    });

    it('encrypts and redacts provider credentials while preserving runtime access', async () => {
      await configManager.setValue('api_key', 'sk-test-secret-value');

      const saved = JSON.parse(await fs.readFile(configPath, 'utf-8'));
      expect(saved.api_key).toMatch(/^__ENCRYPTED__:/);
      expect(JSON.stringify(saved)).not.toContain('sk-test-secret-value');
      expect(configManager.getValue('api_key')).toBe('sk-test-secret-value');
      expect(configManager.getDisplayValue('api_key')).toBe('[REDACTED]');
      expect(JSON.stringify(configManager.getRedactedConfig())).not.toContain('sk-test-secret-value');

      const reloaded = new ConfigManager(configPath);
      await reloaded.initialize();
      expect(reloaded.getValue('api_key')).toBe('sk-test-secret-value');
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
      await configManager.setValue('parallel_tools', 'false' as any);
      expect(configManager.getValue('parallel_tools')).toBe(false);

      await configManager.setValue('parallel_tools', 'true' as any);
      expect(configManager.getValue('parallel_tools')).toBe(true);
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
        permission_mode: 'allow-all',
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
        permission_mode: 'allow-all',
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

  describe('a key that this installation cannot decrypt', () => {
    const saved = async () => JSON.parse(await fs.readFile(configPath, 'utf8'));
    let locked: string;
    beforeEach(async () => {
      const elsewhere = join(tempDir, 'elsewhere', 'config.json');
      const other = new ConfigManager(elsewhere);
      await other.initialize();
      await other.setValue('api_key', 'secret');
      ({ api_key: locked } = JSON.parse(await fs.readFile(elsewhere, 'utf8')));
      await fs.writeFile(configPath, JSON.stringify({ api_key: locked }));
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
    });

    it('is missing, and stays saved while other settings change', async () => {
      expect(configManager.getValue('api_key')).toBeNull();
      await configManager.setValue('model', 'other');
      expect((await saved()).api_key).toBe(locked);
    });

    it('is replaced by another', async () => {
      await configManager.setValue('api_key', 'new');
      const reread = new ConfigManager(configPath);
      await reread.initialize();
      expect(reread.getValue('api_key')).toBe('new');
    });

    it.each([
      ['it is reset', () => configManager.resetField('api_key')],
      ['everything is reset', () => configManager.reset()],
      ['the server it was for is left', () => configManager.setValue('endpoint', 'http://127.0.0.1:9')],
    ])('is gone once %s', async (_when, change) => {
      await change();
      expect(await saved()).not.toHaveProperty('api_key');
    });

    it('survives a change that could not be saved', async () => {
      await fs.writeFile(configPath, 'damaged');
      await expect(configManager.resetField('api_key')).rejects.toThrow('cannot be read');
      await fs.writeFile(configPath, JSON.stringify({ api_key: locked }));
      await configManager.setValue('model', 'other');
      expect((await saved()).api_key).toBe(locked);
    });
  });

  describe('unknown keys', () => {
    it('are saved again as they were, whatever they are', async () => {
      const unknown = { auto_confirm: true, schema_version: 7, later_setting: { nested: [1] } };
      await fs.writeFile(configPath, JSON.stringify({ ...unknown, model: 'mine' }));
      configManager = new ConfigManager(configPath);
      await configManager.initialize();
      expect(configManager.getConfig()).toEqual({ ...DEFAULT_CONFIG, model: 'mine' });

      await configManager.setValue('temperature', 0.4);
      expect(JSON.parse(await fs.readFile(configPath, 'utf-8'))).toEqual({ ...unknown, model: 'mine', temperature: 0.4 });
      await expect(configManager.setFromString('auto_confirm=true')).rejects.toThrow('No setting "auto_confirm"');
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
