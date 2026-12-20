import React, { useEffect, useState } from 'react';
import type { Config } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ConfigCommand } from '@agent/commands/ConfigCommand.js';
import { configurationCategories, settingDetails } from '@config/configPresentation.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { CONFIG_CHOICES, CONFIG_DESCRIPTIONS, formatConfigValue, SECRET_CONFIG_KEYS } from '@config/metadata.js';
import { readSearchConfiguration } from '@services/SearchConfiguration.js';
import { ManagementMenu, type MenuPage, type MenuRow } from './ManagementMenu.js';

interface Props {
  registry: ServiceRegistry;
  onClose: () => void;
  launch: (input: string) => void;
}

const categories = configurationCategories();
const label = (key: keyof Config) => key.replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());

export function ConfigMenu({ registry, onClose, launch }: Props) {
  const manager = registry.get('config_manager');
  const integration = registry.get('integration_store');
  const [search, setSearch] = useState<Partial<Config>>({});
  useEffect(() => {
    let active = true;
    if (integration) void readSearchConfiguration(integration).then(settings => {
      if (active) setSearch(settings);
    }).catch(() => { if (active) setSearch({}); });
    return () => { active = false; };
  }, [integration]);

  const root = (): MenuPage => {
    if (!manager) return { title: 'Settings', description: 'Settings are unavailable.', rows: [] };
    const config = { ...manager.getConfig(), ...search };
    const launchRow = (input: string, title: string): MenuRow => ({
      id: input, label: title, run: async () => { launch(input); return ''; },
    });
    const review = (key: keyof Config, value?: string): MenuPage => {
      const reset = value === undefined;
      const secret = SECRET_CONFIG_KEYS.has(key);
      const target = reset ? formatConfigValue(key, DEFAULT_CONFIG[key]) : secret ? 'New credential' : value;
      return {
        title: (reset ? 'Reset ' : 'Change ') + label(key).toLowerCase() + '?',
        body: 'Current · ' + formatConfigValue(key, config[key]) + '\nNew · ' + target,
        rows: [
          { id: 'cancel', label: 'Cancel', back: true },
          { id: 'save', label: reset ? 'Reset setting' : 'Save setting', danger: reset, after: { root: true },
            run: async () => {
              // Use the same validation, runtime synchronization and storage as direct commands.
              const args = reset ? ['reset', key] : ['set', key + '=' + (secret ? JSON.stringify(value) : value)];
              const result = await new ConfigCommand().execute(args, [], registry);
              if (result.metadata?.isError) {
                throw new Error(secret ? 'Unable to save credential. Check the value and try again.' : result.response ?? 'Command failed');
              }
              if (integration && (key === 'search_api_key' || key === 'search_provider')) {
                setSearch(await readSearchConfiguration(integration));
              }
              return result.confirmation ?? result.response ?? 'Saved';
            } },
        ],
      };
    };
    const setting = (key: keyof Config): MenuPage => {
      const choices = CONFIG_CHOICES[key] ?? (typeof DEFAULT_CONFIG[key] === 'boolean' ? ['true', 'false'] : []);
      const secret = SECRET_CONFIG_KEYS.has(key);
      const rows: MenuRow[] = choices.map(value => ({
        id: value, label: value, open: () => review(key, value),
      }));
      if (key === 'model' || key === 'service_model') {
        rows.push(launchRow(key === 'model' ? '/model' : '/model service', 'Choose a model'));
      } else if (!choices.length) {
        rows.push({ id: 'edit', label: secret ? 'Enter new key' : 'Edit value', open: () => ({
          title: label(key), rows: [], input: {
            secret, placeholder: secret ? 'Key' : 'New value',
            initial: secret ? undefined : formatConfigValue(key, config[key]),
            next: value => review(key, value),
          },
        }) });
      }
      rows.push({ id: 'reset', label: 'Reset to default', danger: true, open: () => review(key) });
      return {
        title: label(key), meta: key,
        body: settingDetails(config, key),
        rows,
      };
    };
    const list = (title: string, keys: (keyof Config)[]): MenuPage => ({
      title,
      description: !keys.length ? 'All settings use their defaults.' : undefined,
      rows: keys.map(key => {
        if (key === 'model_connections') return launchRow('/connections', 'Model connections');
        if (key === 'model_efforts') return launchRow('/model', 'Reasoning effort by model');
        if (key.startsWith('search_') && search.search_provider === undefined)
          return { id: key, label: label(key), detail: 'Search settings are unavailable.' };
        return {
          id: key, label: label(key) + ' · ' + formatConfigValue(key, config[key]),
          detail: CONFIG_DESCRIPTIONS[key] ?? key, open: () => setting(key),
        };
      }),
    });
    return {
      title: 'Settings',
      rows: [
        ...Object.entries(categories).map(([name, keys]) => ({
          id: name, label: name, detail: keys.length + ' settings', open: () => list(name, keys),
        })),
        { id: 'changed', label: 'Changed settings', open: () => list('Changed settings',
          Object.values(categories).flat().filter(key => JSON.stringify(config[key]) !== JSON.stringify(DEFAULT_CONFIG[key]))) },
        launchRow('/connections', 'Model connections'),
        launchRow('/config setup', 'Connection setup'),
        { ...launchRow('/config reset', 'Reset app settings'), danger: true },
      ],
    };
  };
  return <ManagementMenu root={root} onClose={onClose}/>;
}
