import { ConfigCommand } from '@agent/commands/ConfigCommand.js';
import { configurationCategories, settingDetails } from '@config/configPresentation.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { CONFIG_CHOICES, CONFIG_DESCRIPTIONS, formatConfigValue, SECRET_CONFIG_KEYS } from '@config/metadata.js';
import { readSearchConfiguration } from '@services/SearchConfiguration.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { Config } from '@shared/index.js';
import { confirm } from '../pages/confirmation.js';
import { page, type Next, type PageSource, type Row, type SurfaceRequest } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { question, runCommand, type SurfaceContext } from './context.js';

const categories = configurationCategories();
const nameOf = (key: keyof Config) => key.replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());

/** The settings as they are now. Those of web search are kept encrypted and can be unreadable. */
async function currentSettings(registry: ServiceRegistry): Promise<{ config: Config; searchAvailable: boolean }> {
  const manager = registry.get('config_manager');
  if (!manager) throw new Error('Settings are unavailable');
  const store = registry.get('integration_store');
  const search = store && await readSearchConfiguration(store).catch(() => undefined);
  return { config: { ...manager.getConfig(), ...search }, searchAvailable: !!search };
}

const goTo = (id: string, label: string, surface: SurfaceRequest): Row => ({
  id, label, run: { label: 'open', run: async () => ({ to: 'surface', surface }) },
});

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
        detail: keys.map(nameOf).join(', '),
        open: { verb: 'open', page: settingsPage(registry, name, () => keys) },
      })),
      { id: 'changed', label: 'Changed settings', meta: String(changed.length), open: { verb: 'open', page: settingsPage(registry, 'Changed settings', changedKeys) } },
      goTo('connections', 'Model connections', { kind: 'connections' }),
      goTo('setup', 'Setup', { kind: 'setup' }),
      { id: 'reset', label: 'Reset all settings…', danger: true, open: { verb: 'review', page: confirm({
        question: 'Reset all settings?',
        effect: `${plural(changed.length, 'changed setting')} go back to the defaults. Web search settings are kept.`,
        verb: 'Reset',
        run: () => runCommand(new ConfigCommand(), registry, ['reset'], 'root'),
      }) } },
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
        if (key === 'model_connections') return goTo(key, 'Model connections', { kind: 'connections' });
        if (key === 'model_efforts') return goTo(key, 'Reasoning effort by model', { kind: 'model', role: 'ally' });
        return {
          id: key, label: nameOf(key), meta: formatConfigValue(key, config[key]), detail: CONFIG_DESCRIPTIONS[key] ?? key,
          unavailable: key.startsWith('search_') && !searchAvailable ? 'cannot be read' : undefined,
          open: { verb: 'change', page: settingPage(registry, key) },
        };
      }),
    };
  });

const settingPage = (registry: ServiceRegistry, key: keyof Config): PageSource => page('setting', async () => {
  const { config } = await currentSettings(registry);
  const secret = SECRET_CONFIG_KEYS.has(key);
  const choices = CONFIG_CHOICES[key] ?? (typeof DEFAULT_CONFIG[key] === 'boolean' ? ['true', 'false'] : []);
  const current = String(config[key]);
  const save = async (value: string, to: 'stay' | 'back'): Promise<Next> => {
    try {
      return await runCommand(new ConfigCommand(), registry, ['set', `${key}=${secret ? JSON.stringify(value) : value}`], to);
    } catch (error) {
      // The reason can repeat what was typed.
      throw secret ? new Error('The key was not saved. Check it and try again.') : error;
    }
  };
  const rows: Row[] = choices.map(value => ({
    id: value, label: value, current: value === current, run: { label: 'save', run: () => save(value, 'stay') },
  }));
  if (key === 'model' || key === 'service_model') {
    rows.push(goTo('choose', 'Choose a model', { kind: 'model', role: key === 'model' ? 'ally' : 'service' }));
  } else if (!choices.length) {
    rows.push({ id: 'edit', label: secret ? 'Enter a new key' : 'Change the value', open: { verb: 'edit', page: question(nameOf(key), {
      secret, placeholder: secret ? 'Key' : 'New value', initial: secret ? undefined : formatConfigValue(key, config[key]),
    }, 'save', value => save(value, 'back')) } });
  }
  rows.push({ id: 'reset', label: 'Reset to the default…', danger: true, open: { verb: 'review', page: confirm({
    question: `Reset ${nameOf(key).toLowerCase()}?`,
    effect: `It goes from ${formatConfigValue(key, config[key])} back to ${formatConfigValue(key, DEFAULT_CONFIG[key])}.`,
    verb: 'Reset',
    run: () => runCommand(new ConfigCommand(), registry, ['reset', key], 'back'),
  }) } });
  return { kind: 'report', title: nameOf(key), meta: key, body: { text: settingDetails(config, key) }, rows, };
});
