/**
 * IntegrationStore - Integration settings persistence service
 *
 * Manages storage and retrieval of external service integrations.
 * Stores settings in ~/.ally/integrations.json with encryption
 * for sensitive fields like API keys using AES-256-GCM.
 */

import { join } from 'path';
import { ALLY_HOME } from '../config/paths.js';
import { logger } from './Logger.js';
import { CryptoService, CRYPTO_SALTS } from './CryptoService.js';
import { formatError } from '../utils/errorUtils.js';
import { JsonFile, objectWith } from '../utils/jsonFile.js';
import type { IService } from '../types/index.js';
import type { IntegrationSettings, SearchProviderType } from '../types/integration.js';
import {
  DEFAULT_INTEGRATION_SETTINGS,
  INTEGRATION_FILES,
} from '../types/integration.js';

export class IntegrationStore implements IService {
  private settings: IntegrationSettings = { ...DEFAULT_INTEGRATION_SETTINGS };
  private crypto = new CryptoService({ salt: CRYPTO_SALTS.INTEGRATION });
  private initialized = false;

  private readonly file = new JsonFile(join(ALLY_HOME, INTEGRATION_FILES.SETTINGS), objectWith<IntegrationSettings>(), 0o600);
  /** A saved key that this installation cannot decrypt. It stays saved until there is another or another provider. */
  private lockedKey: string | null = null;

  /**
   * Encrypt the API key for storage
   */
  private encryptAPIKey(key: string | null): string | null {
    if (key === null) {
      return null;
    }

    // Already encrypted
    if (this.crypto.isEncrypted(key)) {
      return key;
    }

    const encryptedValue = this.crypto.encrypt(key);
    return this.crypto.wrapEncrypted(encryptedValue);
  }

  /**
   * Decrypt the API key from storage
   */
  private decryptAPIKey(key: string | null): string | null {
    if (key === null) {
      return null;
    }

    // Not encrypted (shouldn't happen, but handle gracefully)
    if (!this.crypto.isEncrypted(key)) {
      return key;
    }

    try {
      const encryptedValue = this.crypto.unwrapEncrypted(key);
      return this.crypto.decrypt(encryptedValue);
    } catch (error) {
      logger.error(`[IntegrationStore] Failed to decrypt the API key: ${formatError(error)}`);
      this.lockedKey = key;
      return null;
    }
  }

  /**
   * Initialize the service by loading settings from disk
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    const stored = await this.file.read();
    if (stored) {
      this.settings = {
        searchProvider: stored.searchProvider ?? DEFAULT_INTEGRATION_SETTINGS.searchProvider,
        searchAPIKey: this.decryptAPIKey(stored.searchAPIKey ?? null),
        searchCount: stored.searchCount ?? DEFAULT_INTEGRATION_SETTINGS.searchCount,
      };
    }
    this.initialized = true;
  }

  /**
   * Cleanup the service - save settings and release resources
   */
  async cleanup(): Promise<void> {
    if (!this.initialized) {
      return;
    }

    try {
      await this.saveSettings();
      logger.debug('[IntegrationStore] Cleanup completed');
    } catch (error) {
      logger.error(
        `[IntegrationStore] Cleanup failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    this.crypto.clearKey();
    this.initialized = false;
  }

  /**
   * Get current integration settings
   */
  getSettings(): IntegrationSettings {
    return { ...this.settings };
  }

  /**
   * Set the search provider
   * Resets API key if provider changes
   */
  setSearchProvider(provider: SearchProviderType): void {
    if (this.settings.searchProvider !== provider) {
      this.settings.searchProvider = provider;
      // Reset API key when provider changes
      this.settings.searchAPIKey = null;
      this.lockedKey = null;
      logger.debug(`[IntegrationStore] Search provider set to '${provider}', API key reset`);
    } else {
      logger.debug(`[IntegrationStore] Search provider unchanged: '${provider}'`);
    }
  }

  /**
   * Set the search API key
   */
  setSearchAPIKey(key: string | null): void {
    this.settings.searchAPIKey = key;
    this.lockedKey = null;
    logger.debug(`[IntegrationStore] Search API key ${key ? 'set' : 'cleared'}`);
  }

  /**
   * Increment the search usage counter
   */
  incrementSearchCount(): void {
    this.settings.searchCount++;
    logger.debug(`[IntegrationStore] Search count incremented to ${this.settings.searchCount}`);
  }

  /**
   * Check if search is fully configured (provider selected and API key set)
   */
  isSearchConfigured(): boolean {
    const { searchProvider, searchAPIKey } = this.settings;

    // 'none' provider doesn't require configuration
    if (searchProvider === 'none') {
      return false;
    }

    return searchAPIKey !== null && searchAPIKey.length > 0;
  }

  /**
   * Save settings to disk
   */
  async saveSettings(): Promise<void> {
    await this.file.write({ ...this.settings, searchAPIKey: this.encryptAPIKey(this.settings.searchAPIKey) ?? this.lockedKey });
  }
}
