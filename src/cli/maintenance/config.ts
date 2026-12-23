import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { formatConfigValue } from '../../config/metadata.js';
import type { ConfigManager } from '../../services/ConfigManager.js';
import { IntegrationStore } from '../../services/IntegrationStore.js';
import {
  isSearchConfigField, readSearchConfiguration, updateSearchConfiguration, updateSearchConfigurationFromString, type SearchConfigField,
} from '../../services/SearchConfiguration.js';
import type { Config } from '../../types/index.js';
import { plural } from '../../utils/format.js';
import { UserError } from '../../utils/UserError.js';
import type { CLIOptions } from '../arguments.js';
import { confirm, hasTerminal } from '../terminal.js';

/** The settings of web search are kept apart from the others, with their key. */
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
  if (parsed && isSearchConfigField(parsed.key)) {
    const store = await searchStore();
    await changeSearch(store, () => updateSearchConfigurationFromString(store, parsed.key as SearchConfigField, parsed.valueString));
  } else {
    await change(config, () => config.setFromString(assignment));
  }
}

async function reset(config: ConfigManager, key?: string): Promise<void> {
  if (!key) {
    console.log(`Reset ${plural(Object.keys(await config.reset()).length, 'setting')}. Those of web search are kept.`);
    return;
  }
  config.requireKey(key);
  if (isSearchConfigField(key)) {
    const store = await searchStore();
    await changeSearch(store, () => updateSearchConfiguration(store, key, DEFAULT_CONFIG[key]));
  } else {
    await change(config, () => config.resetField(key));
  }
}

type Change = () => Promise<{ key: string; oldValue: unknown; newValue: unknown }>;

const change = (config: ConfigManager, act: Change) => report('api_key', async () => config.getConfig().api_key, act);
const changeSearch = (store: IntegrationStore, act: Change) =>
  report('search_api_key', async () => (await readSearchConfiguration(store)).search_api_key, act);

/** A key does not go along to another server. Nobody was asked about that here, so it is said. */
async function report(secret: 'api_key' | 'search_api_key', read: () => Promise<unknown>, act: Change): Promise<void> {
  const before = await read();
  const { key, oldValue, newValue } = await act();
  const shown = (value: unknown) => formatConfigValue(key as keyof Config, value);
  console.log(`Saved ${key}: ${shown(oldValue)} is now ${shown(newValue)}`);
  if (key !== secret && before && !await read()) console.log(`Deleted ${secret}, which was for the old ${key}`);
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
