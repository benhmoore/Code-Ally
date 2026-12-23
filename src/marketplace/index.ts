/**
 * Marketplace module - Claude-style plugin marketplace system
 */

export { MarketplaceManager } from './MarketplaceManager.js';
export { PluginManager } from './PluginManager.js';
export { PluginLifecycle } from './PluginLifecycle.js';
export type {
  MarketplaceManifest,
  MarketplacePluginEntry,
  PluginManifest,
  InstalledPluginsFile,
  InstalledPluginEntry,
  MarketplaceSource,
  KnownMarketplacesFile,
  KnownMarketplaceEntry,
  BlocklistFile,
  BlocklistEntry,
  PluginInstallResult,
  PluginUninstallResult,
  MarketplaceInfo,
} from './types.js';
