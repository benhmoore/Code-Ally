import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { formatConfigValue } from '../../config/metadata.js';
import type { ConfigManager } from '../../services/ConfigManager.js';
import { IntegrationStore } from '../../services/IntegrationStore.js';
import {
  isSearchConfigField, readSearchConfiguration, updateSearchConfiguration, updateSearchConfigurationFromString,
} from '../../services/SearchConfiguration.js';
import type { Config } from '../../types/index.js';
import { plural } from '../../ui/theme/format.js';
import { UserError } from '../../utils/UserError.js';
import type { CLIOptions } from '../arguments.js';
import { confirm, hasTerminal } from '../terminal.js';

/** The settings of web search are kept apart from the profile. */
async function searchStore(): Promise<IntegrationStore> {
  const store = new IntegrationStore();
  await store.initialize();
  return store;
}

async function readSearch() {
  const search = await readSearchConfiguration(await searchStore());
  return { ...search, search_api_key: search.search_api_key ? '[REDACTED]' : null };
}

async function show(config: ConfigManager, key?: string): Promise<void> {
  if (!key) {
    console.log(JSON.stringify({ ...config.getRedactedConfig(), ...await readSearch() }, null, 2));
    return;
  }
  config.requireKey(key);
  const value = isSearchConfigField(key) ? (await readSearch())[key] : config.getDisplayValue(key);
  console.log(`${key}: ${JSON.stringify(value, null, 2)}`);
}

async function set(config: ConfigManager, assignment: string): Promise<void> {
  if (!assignment.includes('=')) throw new UserError('Name the setting and its value: ally --config-set setting=value');
  const parsed = config.parseKeyValue(assignment);
  report(parsed && isSearchConfigField(parsed.key)
    ? await updateSearchConfigurationFromString(await searchStore(), parsed.key, parsed.valueString)
    : await config.setFromString(assignment));
}

async function reset(config: ConfigManager, key?: string): Promise<void> {
  if (!key) {
    console.log(`Reset ${plural(Object.keys(await config.reset()).length, 'setting')}. Those of web search are kept.`);
    return;
  }
  config.requireKey(key);
  report(isSearchConfigField(key)
    ? await updateSearchConfiguration(await searchStore(), key, DEFAULT_CONFIG[key])
    : await config.resetField(key));
}

function report({ key, oldValue, newValue }: { key: string; oldValue: unknown; newValue: unknown }): void {
  const shown = (value: unknown) => formatConfigValue(key as keyof Config, value);
  console.log(`Saved ${key}: ${shown(oldValue)} is now ${shown(newValue)}`);
}

async function mayResetAll({ yes }: CLIOptions): Promise<boolean> {
  if (yes) return true;
  if (!hasTerminal()) throw new UserError('Nobody can be asked here. Add --yes to reset all settings.');
  return confirm('Reset all settings to the defaults? Saved model connections and their keys are deleted.');
}

/** `--init` is not here: it opens the conversation, with setup in front of it. */
export async function runConfigMaintenance(options: CLIOptions, config: ConfigManager): Promise<boolean> {
  const { configShow, configSet, configReset } = options;
  const named = (option: string | true) => option === true ? undefined : option;
  if (configShow !== undefined) {
    await show(config, named(configShow));
  } else if (configSet !== undefined) {
    await set(config, configSet);
  } else if (configReset !== undefined) {
    const key = named(configReset);
    if (key || await mayResetAll(options)) await reset(config, key);
    else console.log('Nothing was changed');
  } else {
    return false;
  }
  return true;
}
