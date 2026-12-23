import { configCommand } from '@agent/commands/ConfigCommand.js';
import { configurationCategories, settingFacts } from '@config/configPresentation.js';
import { DEFAULT_CONFIG, getConfigType, validateConfigValue } from '@config/defaults.js';
import { CONFIG_CHOICES, CONFIG_DESCRIPTIONS, formatConfigValue, SECRET_CONFIG_KEYS, settingName } from '@config/metadata.js';
import { readSearchConfiguration } from '@services/SearchConfiguration.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { Config } from '@shared/index.js';
import { nested, page, type Next, type PageSource, type Row } from '../pages/page.js';
import { plural } from '@utils/format.js';
import { connectionsPage, FOLLOWS, modelPage, primaryConnectionPage } from './connections.js';
import { question, runCommand, type SurfaceContext } from './context.js';
import { keyStatus } from './endpoints.js';
import { setupPage } from './setup.js';

const categories = configurationCategories();

/** The settings as they are now. Those of web search are kept encrypted and can be unreadable. */
async function currentSettings(registry: ServiceRegistry): Promise<{ config: Config; searchAvailable: boolean }> {
  const manager = registry.get('config_manager');
  if (!manager) throw new Error('Settings are unavailable');
  const store = registry.get('integration_store');
  const search = store && await readSearchConfiguration(store).catch(() => undefined);
  return { config: { ...manager.getConfig(), ...search }, searchAvailable: !!search };
}

const goTo = (id: string, label: string, surface: PageSource, meta?: Row['meta']): Row => ({ id, label, meta, open: { verb: 'open', page: nested(surface) } });

export const configPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('settings', async () => {
  const settings = await currentSettings(registry);
  const changed = changedKeys(settings.config);
  return {
    kind: 'list',
    title: 'Settings',
    rows: Object.entries(categories).map(([name, keys]): Row => ({
      id: name, label: name, meta: plural(keys.length, 'setting'), detail: keys.map(settingName).join(', '),
      open: { verb: 'open', page: settingsPage(registry, name, () => keys) },
    })),
    // Whoever types is after a setting, wherever it is kept.
    search: Object.entries(categories).flatMap(([name, keys]) => keys.map(key => settingRow(registry, settings, key, name))),
    actions: [
      { id: 'changed', label: 'Changed settings', meta: String(changed.length), open: { verb: 'open', page: settingsPage(registry, 'Changed settings', changedKeys) } },
      goTo('connections', settingName('model_connections'), connectionsPage({ registry })),
      goTo('setup', 'Set up a model server', setupPage({ registry })),
      { id: 'reset', label: 'Reset all settings…', danger: true, unavailable: changed.length ? undefined : 'nothing has changed',
        run: { label: 'review', run: () => runCommand(registry, configCommand, 'reset', {}, 'root') } },
    ],
  };
});

const changedKeys = (config: Config): (keyof Config)[] => Object.values(categories).flat()
  .filter(key => JSON.stringify(config[key]) !== JSON.stringify(DEFAULT_CONFIG[key]));

type CurrentSettings = Awaited<ReturnType<typeof currentSettings>>;

/** What a setting is and where it is changed: on the page of the thing it belongs to, if there is one. */
function settingRow(registry: ServiceRegistry, { config, searchAvailable }: CurrentSettings, key: keyof Config, category?: string): Row {
  const label = settingName(key);
  const meta = [formatConfigValue(key, config[key]), category];
  switch (key) {
    case 'provider':
    case 'endpoint': return goTo(key, label, primaryConnectionPage({ registry }, key), meta);
    case 'api_key': return goTo(key, label, primaryConnectionPage({ registry }, 'key'), [keyStatus({ provider: config.provider ?? 'ollama', api_key: config.api_key ?? null }), category]);
    case 'model': return goTo(key, label, modelPage({ registry }, 'ally'), meta);
    case 'service_model': return goTo(key, label, modelPage({ registry }, 'service'), [config.service_model ?? FOLLOWS, category]);
    case 'model_efforts': return goTo(key, label, modelPage({ registry }, 'ally'), category);
    case 'model_connections': return goTo(key, label, connectionsPage({ registry }), category);
    default: return {
      id: key, label, meta, detail: CONFIG_DESCRIPTIONS[key],
      unavailable: key.startsWith('search_') && !searchAvailable ? 'cannot be read' : undefined,
      open: { verb: 'change', page: settingPage(registry, key) },
    };
  }
}

const settingsPage = (registry: ServiceRegistry, title: string, keysOf: (config: Config) => (keyof Config)[]): PageSource =>
  page('settings', async () => {
    const settings = await currentSettings(registry);
    return {
      kind: 'list',
      title,
      empty: 'Every setting has its default value.',
      rows: keysOf(settings.config).map(key => settingRow(registry, settings, key)),
    };
  });

/** A value the way it is typed: text as it is, and anything else as JSON. */
const asTyped = (value: unknown): string | undefined =>
  value == null ? undefined : typeof value === 'string' ? value : JSON.stringify(value);

function fromTyped(key: keyof Config, text: string): unknown {
  if (getConfigType(key) === 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    // It is not a value of this setting, which is for the validation to say.
    return text;
  }
}

const settingPage = (registry: ServiceRegistry, key: keyof Config): PageSource => page('setting', async () => {
  const { config } = await currentSettings(registry);
  const secret = SECRET_CONFIG_KEYS.has(key);
  const boolean = getConfigType(key) === 'boolean';
  const choices = CONFIG_CHOICES[key] ?? (boolean ? ['true', 'false'] : []);
  const save = async (value: string, to: 'stay' | 'back'): Promise<Next> => {
    try {
      return await runCommand(registry, configCommand, 'set', { 'setting=value': `${key}=${value}` }, to);
    } catch (error) {
      // The reason can repeat what was typed.
      throw secret ? new Error('The key was not saved. Check it and try again.') : error;
    }
  };
  const facts = settingFacts(config, key);
  const actions: Row[] = [];
  if (!choices.length) actions.push({ id: 'edit', label: secret ? 'Enter a new key' : 'Change the value', open: { verb: 'edit', page: question(settingName(key), {
    secret,
    initial: secret ? undefined : asTyped(config[key]),
    hint: secret ? config[key] ? 'It replaces the saved key' : undefined : facts.find(({ label }) => label === 'Accepted')?.value,
    validate: text => {
      const { valid, error } = validateConfigValue(key, fromTyped(key, text.trim()));
      return valid ? undefined : error;
    },
  }, { label: 'save', run: value => save(JSON.stringify(fromTyped(key, value)), 'back') }) } });
  actions.push({ id: 'reset', label: 'Reset to the default…', danger: true,
    unavailable: JSON.stringify(config[key]) === JSON.stringify(DEFAULT_CONFIG[key]) ? 'it is the default' : undefined,
    run: { label: 'review', run: () => runCommand(registry, configCommand, 'reset', { setting: key }, 'back') } });
  return {
    kind: 'list',
    title: settingName(key),
    text: CONFIG_DESCRIPTIONS[key],
    // A typed command stays in the terminal, where a secret has no place.
    facts: secret ? facts : [...facts, { label: 'Command', value: `/config set ${key}=<value>` }],
    rows: choices.map(value => ({
      id: value, label: formatConfigValue(key, boolean ? value === 'true' : value), current: value === String(config[key]),
      run: { label: 'save', run: () => save(value, 'stay') },
    })),
    actions,
  };
});
