/** The settings: what is saved, what holds for this run only, and the changes to both. */

import { dirname, join } from 'path';
import type { Config, IService } from '../types/index.js';
import { reconcileRoutes } from '../config/modelConnections.js';
import { DEFAULT_CONFIG, isDefault, validateConfigValue } from '../config/defaults.js';
import { CONFIG_FILE } from '../config/paths.js';
import { logger } from './Logger.js';
import { CryptoService, CRYPTO_SALTS } from './CryptoService.js';
import { JsonFile } from '../utils/jsonFile.js';
import { nearest } from '../utils/nearest.js';
import { UserError } from '../utils/UserError.js';
import {
  migrateRecord,
  stampVersion,
  SCHEMA_VERSION_KEY,
} from '../utils/versionedStore.js';
import { CONFIG_SCHEMA } from '../config/schemas.js';
import { SECRET_CONFIG_KEYS } from '../config/metadata.js';
import { providerConfigUpdates } from '../config/providers.js';
import { normalizePermissionConfig } from '../security/PermissionMode.js';

/** A config from before schema versioning is brought up to date. */
const parseSettings = (contents: unknown) => migrateRecord<Record<string, unknown>>(contents, CONFIG_SCHEMA);

export class ConfigManager implements IService {
  private _config: Config;
  /** Process-local precedence layer (for CLI flags); never written to disk. */
  private _runtimeOverrides: Partial<Config> = {};
  private readonly file: JsonFile<Record<string, unknown>>;
  private readonly crypto: CryptoService;
  /** Saved entries that this build cannot use. They are written back as they are, so that no save loses them. */
  private kept: Record<string, unknown> = {};

  constructor(configPath: string = CONFIG_FILE) {
    this.file = new JsonFile(configPath, parseSettings, 0o600);
    this._config = { ...DEFAULT_CONFIG };
    this.crypto = new CryptoService({ salt: CRYPTO_SALTS.CONFIG, keyPath: join(dirname(configPath), '.secret-key') });
  }

  /** A file that cannot be read stops the launch. Going on without it would look like a new installation. */
  async initialize(): Promise<void> {
    const { known, kept } = this.recognize(await this.file.read() ?? {});
    this.kept = kept;
    this._config = { ...DEFAULT_CONFIG, ...known };
    if (Object.keys(kept).length) logger.debug(`[CONFIG] Keeping unused settings: ${Object.keys(kept).join(', ')}`);
  }

  /** Every change is saved as it is made. */
  async cleanup(): Promise<void> {}

  /** Tell the settings this build has from what it must hand on as it is. */
  private recognize(stored: Record<string, unknown>): { known: Partial<Config>; kept: Record<string, unknown> } {
    const known: Partial<Config> = {};
    const { plain, locked } = this.decryptSecrets(stored);
    // A secret that this installation cannot decrypt stays saved until there is another.
    const kept: Record<string, unknown> = { ...locked };
    for (const [key, value] of Object.entries(normalizePermissionConfig(plain))) {
      if (key === SCHEMA_VERSION_KEY) continue;
      if (!(key in DEFAULT_CONFIG)) {
        kept[key] = value;
        continue;
      }
      const { valid, coercedValue, error } = validateConfigValue(key as keyof Config, value);
      if (valid) known[key as keyof Config] = coercedValue;
      else logger.warn(`[CONFIG] Invalid value for ${key}: ${error}. Using the default.`);
    }
    return { known, kept };
  }

  /** Save what differs from the defaults. */
  private async save(): Promise<void> {
    const changed = Object.fromEntries(this.getKeys()
      .filter(key => !isDefault(this._config, key))
      .map(key => [key, this._config[key] ?? null]));
    await this.file.write(stampVersion({ ...this.kept, ...this.encryptSecrets(changed) }, CONFIG_SCHEMA));
  }

  /**
   * Get the complete configuration object
   */
  getConfig(): Readonly<Config> {
    return { ...this._config, ...this._runtimeOverrides };
  }

  getRedactedConfig(): Readonly<Config> {
    const config = { ...this.getConfig() };
    for (const key of SECRET_CONFIG_KEYS) {
      if (config[key]) (config as any)[key] = '[REDACTED]';
    }
    return config;
  }

  getDisplayValue<K extends keyof Config>(key: K): Config[K] | string {
    const value = this.getValue(key);
    if (key === 'temperature' && value === undefined) return '(model default)';
    return SECRET_CONFIG_KEYS.has(key) && value ? '[REDACTED]' : value;
  }

  private encryptSecrets(config: Partial<Config>): Partial<Config> {
    const result = { ...config };
    for (const key of SECRET_CONFIG_KEYS) {
      const value = key === 'model_connections' && result[key] ? JSON.stringify(result[key]) : result[key];
      if (typeof value === 'string' && value && !this.crypto.isEncrypted(value)) {
        (result as any)[key] = this.crypto.wrapEncrypted(this.crypto.encrypt(value));
      }
    }
    return result;
  }

  private decryptSecrets(config: Record<string, unknown>): { plain: Record<string, unknown>; locked: Record<string, unknown> } {
    const plain = { ...config };
    const locked: Record<string, unknown> = {};
    for (const key of SECRET_CONFIG_KEYS) {
      const value = plain[key];
      if (typeof value !== 'string' || !this.crypto.isEncrypted(value)) continue;
      try {
        const text = this.crypto.decrypt(this.crypto.unwrapEncrypted(value));
        plain[key] = key === 'model_connections' ? JSON.parse(text) : text;
      } catch {
        logger.warn(`[CONFIG] Could not decrypt ${key}; ignoring the stored value`);
        delete plain[key];
        locked[key] = value;
      }
    }
    return { plain, locked };
  }

  /**
   * Get a specific configuration value
   *
   * @param key - Configuration key
   * @param defaultValue - Optional default if key doesn't exist
   * @returns The configuration value
   */
  getValue<K extends keyof Config>(key: K): Config[K];
  getValue<K extends keyof Config>(key: K, defaultValue: Config[K]): Config[K];
  getValue<K extends keyof Config>(key: K, defaultValue?: Config[K]): Config[K] {
    if (Object.prototype.hasOwnProperty.call(this._runtimeOverrides, key)) {
      return this._runtimeOverrides[key] as Config[K];
    }
    if (key in this._config) {
      return this._config[key];
    }
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    return DEFAULT_CONFIG[key];
  }

  /**
   * Set a configuration value with validation
   *
   * Validates the value against the expected type and saves the configuration.
   *
   * @param key - Configuration key
   * @param value - New value to set
   * @throws Error if validation fails
   */
  async setValue(key: 'auto_confirm', value: boolean | string): Promise<void>;
  async setValue<K extends keyof Config>(key: K, value: Config[K]): Promise<void>;
  async setValue(key: keyof Config | 'auto_confirm', value: unknown): Promise<void> {
    await this.setValues({ [key]: value } as Partial<Config>);
  }

  /**
   * Set multiple configuration values at once
   *
   * @param values - Object with key-value pairs to set
   * @throws Error if any validation fails
   */
  async setValues(values: Partial<Config> & { auto_confirm?: unknown }): Promise<void> {
    // Validate all values first
    const validations: Array<[keyof Config, any]> = [];

    for (const [key, value] of Object.entries(this.normalizePermissionUpdates(values))) {
      if (key in DEFAULT_CONFIG) {
        const validation = validateConfigValue(key as keyof Config, value);

        if (!validation.valid) throw new UserError(validation.error);

        validations.push([key as keyof Config, validation.coercedValue]);
      } else {
        throw new UserError(`No setting "${key}"`);
      }
    }

    const updates = reconcileRoutes(this.getConfig(), providerConfigUpdates(this.getConfig(), Object.fromEntries(validations) as Partial<Config>));
    const previous = { ...this._config };
    const previousOverrides = { ...this._runtimeOverrides };
    // Apply all validated values, including dependent provider defaults.
    for (const [key, value] of Object.entries(updates) as [keyof Config, unknown][]) {
      (this._config as any)[key] = value;
      delete this._runtimeOverrides[key];
    }

    // Save to disk
    try {
      await this.save();
    } catch (error) {
      this._config = previous;
      this._runtimeOverrides = previousOverrides;
      throw error;
    }
  }

  /**
   * Apply validated process-local configuration without saving it.
   * Explicit persistent updates later in the run take ownership of their keys
   * and remove the corresponding overlay entry.
   */
  applyRuntimeOverrides(values: Partial<Config> & { auto_confirm?: unknown }): void {
    const validated: Partial<Config> = {};
    for (const [key, value] of Object.entries(this.normalizePermissionUpdates(values))) {
      if (!(key in DEFAULT_CONFIG)) throw new UserError(`No setting "${key}"`);
      const result = validateConfigValue(key as keyof Config, value);
      if (!result.valid) {
        throw new UserError(result.error);
      }
      (validated as any)[key] = result.coercedValue;
    }
    this._runtimeOverrides = { ...this._runtimeOverrides, ...reconcileRoutes(this.getConfig(), providerConfigUpdates(this.getConfig(), validated)) };
  }

  hasConnectionOverrides(): boolean {
    return ['provider', 'endpoint', 'api_key', 'model_connections'].some(key => key in this._runtimeOverrides);
  }

  private normalizePermissionUpdates(values: Partial<Config> & { auto_confirm?: unknown }): Record<string, unknown> {
    if (Object.hasOwn(values, 'auto_confirm')) {
      const validation = validateConfigValue('parallel_tools', values.auto_confirm);
      if (!validation.valid) throw new UserError(`Invalid legacy auto_confirm value: ${validation.error}`);
      return normalizePermissionConfig({ ...values, auto_confirm: validation.coercedValue });
    }
    return values;
  }

  /**
   * Reset configuration to default values
   *
   * @returns Object indicating which values were reset
   */
  async reset(): Promise<Record<string, boolean>> {
    const changes: Record<string, boolean> = {};
    const current = this.getConfig();

    for (const key of Object.keys(DEFAULT_CONFIG) as Array<keyof Config>) {
      if (!isDefault(current, key)) {
        changes[key] = true;
      }
    }

    await this.setValues(DEFAULT_CONFIG);
    return changes;
  }

  /**
   * Check if a configuration key exists
   */
  hasKey(key: string): key is keyof Config {
    return Object.hasOwn(DEFAULT_CONFIG, key);
  }

  /** Refuse a setting that does not exist, with those it could have been. */
  requireKey(key: string): asserts key is keyof Config {
    if (!this.hasKey(key)) throw this.unknownSetting(key);
  }

  unknownSetting(key: string): UserError {
    const similar = this.getSimilarKeys(key);
    return new UserError(`No setting "${key}". ${similar.length ? `Did you mean ${similar.join(' or ')}?` : 'See them all with --config-show or /config show all.'}`);
  }

  /**
   * Get all configuration keys
   */
  getKeys(): Array<keyof Config> {
    return Object.keys(DEFAULT_CONFIG) as Array<keyof Config>;
  }

  /**
   * Export configuration as JSON string
   */
  exportConfig(): string {
    return JSON.stringify(this.getRedactedConfig(), null, 2);
  }

  /**
   * Import configuration from JSON string
   *
   * @param json - JSON string containing configuration
   * @throws Error if JSON is invalid or validation fails
   */
  async importConfig(json: string): Promise<void> {
    try {
      const imported = JSON.parse(json);

      if (typeof imported !== 'object' || imported === null) {
        throw new Error('Invalid configuration format');
      }

      await this.setValues(imported);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`Invalid JSON: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Parse key-value input supporting multiple formats
   *
   * Supports three input formats:
   * 1. key=value
   * 2. key = value (with spaces around =)
   * 3. key value (space-separated)
   *
   * @param input - The key-value string to parse
   * @returns Object with key and valueString, or null if invalid format
   */
  parseKeyValue(input: string): { key: string; valueString: string } | null {
    if (!input || !input.trim()) {
      return null;
    }

    // Try format 1 & 2: key=value or key = value
    const equalsMatch = input.match(/^([^=]+)=(.+)$/);
    if (equalsMatch && equalsMatch[1] && equalsMatch[2]) {
      const key = equalsMatch[1].trim();
      const valueString = equalsMatch[2].trim();
      if (key && valueString) {
        return { key, valueString };
      }
    }

    // Try format 3: key value (space-separated)
    const spaceMatch = input.match(/^(\S+)\s+(.+)$/);
    if (spaceMatch && spaceMatch[1] && spaceMatch[2]) {
      const key = spaceMatch[1].trim();
      const valueString = spaceMatch[2].trim();
      if (key && valueString) {
        return { key, valueString };
      }
    }

    return null;
  }

  /** The settings that a name can have meant: those it is a part of, or else the one it is a slip of. */
  private getSimilarKeys(input: string, limit = 3): string[] {
    const typed = input.toLowerCase();
    const keys: string[] = this.getKeys();
    const containing = keys.filter(key => key.includes(typed))
      .sort((a, b) => Number(b.startsWith(typed)) - Number(a.startsWith(typed)) || a.localeCompare(b))
      .slice(0, limit);
    return containing.length ? containing : [nearest(typed, keys) ?? []].flat();
  }

  /**
   * Set a configuration value from a key-value string
   *
   * High-level method that parses input, validates the key, parses the value,
   * and sets the configuration.
   *
   * @param kvInput - Key-value input string (e.g., "key=value", "key value")
   * @returns Object with key, oldValue, and newValue
   * @throws Error if input format is invalid, key is unknown, or validation fails
   */
  async setFromString(kvInput: string): Promise<{ key: string; oldValue: any; newValue: any }> {
    // Parse the input
    const parsed = this.parseKeyValue(kvInput);

    if (!parsed) {
      throw new UserError('Name the setting and its value: setting=value');
    }

    const { key, valueString } = parsed;
    if (key === 'model_connections') throw new UserError('Manage endpoints with /connections.');
    if (key === 'auto_confirm') {
      let value: unknown = valueString;
      try { value = JSON.parse(valueString); } catch { /* Legacy boolean strings remain accepted. */ }
      const validation = validateConfigValue('parallel_tools', value);
      if (!validation.valid) throw new UserError(`Invalid legacy auto_confirm value: ${validation.error}`);
      return this.setFromString(`permission_mode=${validation.coercedValue ? 'allow-all' : 'manual'}`);
    }

    this.requireKey(key);

    // Parse value (try JSON first, fallback to string)
    let value: any;
    try {
      value = JSON.parse(valueString);
    } catch {
      // Keep as string if not valid JSON
      value = valueString;
    }

    // Get old value before setting
    const oldValue = this.getValue(key as keyof Config);

    // Set the value (this validates and saves)
    await this.setValue(key as keyof Config, value);

    return { key, oldValue, newValue: this.getValue(key as keyof Config) };
  }

  /**
   * Reset a single configuration field to its default value
   *
   * @param key - Configuration key to reset
   * @returns Object with key, oldValue, and newValue (default)
   * @throws Error if key doesn't exist
   */
  async resetField(key: keyof Config): Promise<{ key: string; oldValue: any; newValue: any }> {
    if (key === 'model_connections') throw new UserError('Manage endpoints with /connections.');
    this.requireKey(key);

    const oldValue = this.getValue(key);
    const newValue = DEFAULT_CONFIG[key];

    await this.setValue(key, newValue);

    return { key: key as string, oldValue, newValue };
  }
}
