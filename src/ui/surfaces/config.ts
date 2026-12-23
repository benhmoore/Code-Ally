import { configCommand } from '@agent/commands/ConfigCommand.js';
import { configurationCategories, settingDetails } from '@config/configPresentation.js';
import { DEFAULT_CONFIG, getConfigType, validateConfigValue } from '@config/defaults.js';
import { CONFIG_CHOICES, CONFIG_DESCRIPTIONS, formatConfigValue, SECRET_CONFIG_KEYS, settingName } from '@config/metadata.js';
import { readSearchConfiguration } from '@services/SearchConfiguration.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { Config } from '@shared/index.js';
import { nested, page, type Next, type PageSource, type Row } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { connectionsPage, modelPage } from './connections.js';
import { question, runCommand, type SurfaceContext } from './context.js';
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

const goTo = (id: string, label: string, surface: PageSource): Row => ({ id, label, open: { verb: 'open', page: nested(surface) } });

export const configPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('settings', async () => {
  const { config } = await currentSettings(registry);
  const changed = changedKeys(config);
  return {
    kind: 'list',
    title: 'Settings',
    rows: [
      ...Object.entries(categories).map(([name, keys]): Row => ({
        id: name, label: name, meta: plural(keys.length, 'setting'),
        // Shown for the row in use, and what the filter finds a setting by.
        detail: keys.map(settingName).join(', '),
        open: { verb: 'open', page: settingsPage(registry, name, () => keys) },
      })),
      { id: 'changed', label: 'Changed settings', meta: String(changed.length), open: { verb: 'open', page: settingsPage(registry, 'Changed settings', changedKeys) } },
      goTo('connections', 'Model connections', connectionsPage({ registry })),
      goTo('setup', 'Setup', setupPage({ registry })),
      { id: 'reset', label: 'Reset all settings…', danger: true, unavailable: changed.length ? undefined : 'nothing has changed',
        run: { label: 'review', run: () => runCommand(registry, configCommand, 'reset', {}, 'root') } },
    ],
  };
});

const changedKeys = (config: Config): (keyof Config)[] => Object.values(categories).flat()
  .filter(key => JSON.stringify(config[key]) !== JSON.stringify(DEFAULT_CONFIG[key]));

const settingsPage = (registry: ServiceRegistry, title: string, keysOf: (config: Config) => (keyof Config)[]): PageSource =>
  page('settings', async () => {
    const { config, searchAvailable } = await currentSettings(registry);
    return {
      kind: 'list',
      title,
      empty: 'Every setting has its default value.',
      rows: keysOf(config).map((key): Row => {
        if (key === 'model_connections') return goTo(key, 'Model connections', connectionsPage({ registry }));
        if (key === 'model_efforts') return goTo(key, 'Reasoning effort by model', modelPage({ registry }, 'ally'));
        return {
          id: key, label: settingName(key), meta: formatConfigValue(key, config[key]), detail: CONFIG_DESCRIPTIONS[key] ?? key,
          unavailable: key.startsWith('search_') && !searchAvailable ? 'cannot be read' : undefined,
          open: { verb: 'change', page: settingPage(registry, key) },
        };
      }),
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
  const choices = CONFIG_CHOICES[key] ?? (typeof DEFAULT_CONFIG[key] === 'boolean' ? ['true', 'false'] : []);
  const save = async (value: string, to: 'stay' | 'back'): Promise<Next> => {
    try {
      return await runCommand(registry, configCommand, 'set', { 'setting=value': `${key}=${value}` }, to);
    } catch (error) {
      // The reason can repeat what was typed.
      throw secret ? new Error('The key was not saved. Check it and try again.') : error;
    }
  };
  const rows: Row[] = choices.map(value => ({
    id: value, label: value, current: value === String(config[key]), run: { label: 'save', run: () => save(value, 'stay') },
  }));
  if (key === 'model' || key === 'service_model') {
    rows.push(goTo('choose', 'Choose a model', modelPage({ registry }, key === 'model' ? 'ally' : 'service')));
  } else if (!choices.length) {
    rows.push({ id: 'edit', label: secret ? 'Enter a new key' : 'Change the value', open: { verb: 'edit', page: question(settingName(key), {
      secret,
      initial: secret ? undefined : asTyped(config[key]),
      // Without a value there is only a word for that, which is nothing to edit.
      placeholder: secret ? undefined : formatConfigValue(key, config[key]).replace(/[()]/g, ''),
      hint: secret && config[key] ? 'It replaces the saved key' : undefined,
      validate: text => {
        const { valid, error } = validateConfigValue(key, fromTyped(key, text.trim()));
        return valid ? undefined : error;
      },
    }, { label: 'save', run: value => save(JSON.stringify(fromTyped(key, value)), 'back') }) } });
  }
  rows.push({ id: 'reset', label: 'Reset to the default…', danger: true,
    unavailable: JSON.stringify(config[key]) === JSON.stringify(DEFAULT_CONFIG[key]) ? 'it is the default' : undefined,
    run: { label: 'review', run: () => runCommand(registry, configCommand, 'reset', { setting: key }, 'back') } });
  return { kind: 'report', title: settingName(key), meta: key, body: { text: settingDetails(config, key) }, rows };
});
