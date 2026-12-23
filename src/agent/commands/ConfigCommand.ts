import { DEFAULT_CONFIG, isDefault, validateConfigValue } from '@config/defaults.js';
import { presentConfiguration } from '@config/configPresentation.js';
import { formatConfigValue, publicConfigPatch, SECRET_CONFIG_KEYS, settingName } from '@config/metadata.js';
import { connections } from '@config/modelConnections.js';
import type { ConfigManager } from '@services/ConfigManager.js';
import { moveQuestion } from '@services/ModelConnections.js';
import { identityChangeBlock } from '@services/modelIdentity.js';
import { applyRuntimeConfigUpdates } from '@services/RuntimeConfigSync.js';
import { isSearchConfigField, readSearchConfiguration, updateSearchConfiguration, type SearchConfigField } from '@services/SearchConfiguration.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType, type Config } from '@shared/index.js';
import { plural } from '@utils/format.js';
import { formatError } from '@utils/errorUtils.js';
import { SEARCH_PROVIDER_INFO } from '../../types/integration.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const SMALL_CONTEXT = 32768;

const settingsOf = (context: CommandContext) => service(context, 'config_manager', 'The settings');
/** The settings of web search are kept encrypted, apart from the others. */
const searchStoreOf = (context: CommandContext) => service(context, 'integration_store', 'The web search settings');

/** A value as JSON, or as the plain text it is. */
function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Use settings that were just saved in this session, and tell the terminal. It is told even when they cannot be used yet. */
function apply(registry: ServiceRegistry, updates: Partial<Config>, saved: string): void {
  try {
    applyRuntimeConfigUpdates(registry, updates);
  } catch (error) {
    throw new Error(`${saved}, but could not be applied: ${formatError(error)}. Restart Ally to use them.`, { cause: error });
  } finally {
    registry.get('activity_stream')?.emit({
      id: `config_updated_${Date.now()}`,
      type: ActivityEventType.CONFIG_UPDATED,
      timestamp: Date.now(),
      data: publicConfigPatch(updates),
    });
  }
}

async function show(topic: string | undefined, context: CommandContext): Promise<CommandResult> {
  const store = context.registry.get('integration_store');
  // They cannot always be decrypted, which is no reason to show nothing else.
  const search = store && await readSearchConfiguration(store).catch(() => undefined);
  const manager = settingsOf(context);
  const content = presentConfiguration({ ...manager.getConfig(), ...search }, topic);
  return content ? report(content) : failure(manager.unknownSetting(topic ?? '').message);
}

/** Change one setting, and everything that follows from it. */
async function change(context: CommandContext, write: (manager: ConfigManager) => ReturnType<ConfigManager['resetField']>): Promise<CommandResult> {
  const manager = settingsOf(context);
  const before = manager.getConfig();
  const { key, oldValue, newValue } = await write(manager);
  const after = manager.getConfig();
  const setting = key as keyof Config;
  const updates: Partial<Config> = {
    ...Object.fromEntries(Object.entries(after).filter(([field, value]) => !Object.is(before[field as keyof Config], value))),
    // Saving the same value again is how someone tries again to have it applied.
    [setting]: after[setting],
    ...(key === 'provider' && { endpoint: after.endpoint, api_key: after.api_key }),
  };
  apply(context.registry, updates, 'Settings saved');

  const advice = [
    updates.provider !== undefined && `The base URL is ${after.endpoint}. Choose a model with /model, and set a key with /config setup.`,
    key === 'context_size' && Number(newValue) < SMALL_CONTEXT
      && `For everyday coding use context_size=${SMALL_CONTEXT} or more. A smaller one is for stress testing.`,
  ].filter(Boolean);
  const name = settingName(setting);
  if (!advice.length) return notice(SECRET_CONFIG_KEYS.has(setting) ? `${name} saved` : `${name} set to ${formatConfigValue(setting, newValue)}`);
  return report([
    `${name} set to ${formatConfigValue(setting, newValue)}. It was ${formatConfigValue(setting, oldValue)}.`, ...advice,
  ].join('\n\n'));
}

/** What becomes of the search key when the searches go to another provider, if there is one. */
const searchKeyLoss = (current: Pick<Config, SearchConfigField>, key: SearchConfigField, next: unknown): string | undefined =>
  key === 'search_provider' && current.search_api_key && next !== current.search_provider
    ? `The saved search API key is deleted, because it is for ${formatConfigValue(key, current.search_provider)}.` : undefined;

async function changeSearch(key: SearchConfigField, value: unknown, context: CommandContext): Promise<CommandResult> {
  const { valid, error, coercedValue } = validateConfigValue(key, value);
  if (!valid) return failure(error ?? `This is not a value of ${key}`);
  const effect = searchKeyLoss(await readSearchConfiguration(searchStoreOf(context)), key, coercedValue);
  const save = () => saveSearch(key, coercedValue, context);
  return effect ? ask({ question: 'Change the search provider?', effect, verb: 'Change', danger: true }, save) : save();
}

async function saveSearch(key: SearchConfigField, coercedValue: unknown, context: CommandContext): Promise<CommandResult> {
  const store = searchStoreOf(context);
  await updateSearchConfiguration(store, key, coercedValue);
  const { search_api_key: savedKey } = await readSearchConfiguration(store);
  if (key === 'search_api_key') return notice(coercedValue ? 'Search API key saved' : 'Search API key cleared');
  const provider = SEARCH_PROVIDER_INFO[coercedValue as keyof typeof SEARCH_PROVIDER_INFO];
  const saved = `${settingName(key)} set to ${formatConfigValue(key, coercedValue)}`;
  if (!provider?.requiresAPIKey || savedKey) return notice(saved);
  return report([
    `${saved}. It needs an API key, which you can enter in \`/config\` under ${settingName('search_api_key')}.`,
    provider.signupURL && `Get one at ${provider.signupURL}`,
  ].filter(Boolean).join('\n\n'));
}

const searchProviders = (): CommandResult => report([
  '**Search providers**', '',
  ...Object.entries(SEARCH_PROVIDER_INFO).map(([id, { displayName, description, requiresAPIKey, signupURL }]) =>
    `- \`${id}\` ${displayName}: ${description}${requiresAPIKey ? `. Needs an API key${signupURL ? ` from ${signupURL}` : ''}` : ''}`),
  '', 'Choose one with `/config set search_provider=<provider>`',
].join('\n'));

async function set(assignment: string, context: CommandContext): Promise<CommandResult> {
  const manager = settingsOf(context);
  if (/^search_provider\s*=?$/.test(assignment)) return searchProviders();
  const parsed = manager.parseKeyValue(assignment);
  if (!parsed && manager.hasKey(assignment)) return show(assignment, context);
  if (parsed) {
    const value = parseValue(parsed.valueString);
    if (isSearchConfigField(parsed.key)) return changeSearch(parsed.key, value, context);
    if (['provider', 'model', 'endpoint'].includes(parsed.key)) {
      const { valid, coercedValue } = validateConfigValue(parsed.key as keyof Config, value);
      const block = valid && identityChangeBlock(context.registry, { [parsed.key]: coercedValue });
      if (block) return failure(block);
      const question = valid && moveQuestion(connections(manager.getConfig())[0]!, { [parsed.key]: coercedValue });
      if (question) return ask(question, () => change(context, settings => settings.setFromString(assignment)));
    }
  }
  return change(context, settings => settings.setFromString(assignment));
}

async function reset(key: string | undefined, context: CommandContext): Promise<CommandResult> {
  if (!key) return ask({
    question: 'Reset all settings?',
    effect: 'They go back to the defaults, and saved model connections and their keys are deleted. Web search settings are kept.',
    verb: 'Reset',
    danger: true,
  }, () => resetAll(context));
  if (key === 'model_connections') return failure('Manage model servers with /connections');
  const manager = settingsOf(context);
  if (!manager.hasKey(key)) return failure(manager.unknownSetting(key).message);

  const setting = key as keyof Config;
  const askToReset = (current: Partial<Config>, act: () => Promise<CommandResult>, effect = '') => isDefault(current, setting)
    ? notice(`${settingName(setting)} is at its default already`) : ask({
    question: `Reset "${settingName(setting)}"?`,
    effect: `It goes from ${formatConfigValue(setting, current[setting])} back to ${formatConfigValue(setting, DEFAULT_CONFIG[setting])}. ${effect}`.trim(),
    verb: 'Reset',
    danger: true,
  }, act);
  if (isSearchConfigField(setting)) {
    const current = await readSearchConfiguration(searchStoreOf(context));
    return askToReset(current, () => saveSearch(setting, DEFAULT_CONFIG[setting], context), searchKeyLoss(current, setting, DEFAULT_CONFIG[setting]));
  }
  const block = identityChangeBlock(context.registry, { [setting]: DEFAULT_CONFIG[setting] });
  if (block) return failure(block);
  const config = manager.getConfig();
  const moved = moveQuestion(connections(config)[0]!, { ...(['provider', 'endpoint'].includes(setting) && { [setting]: DEFAULT_CONFIG[setting] }) });
  return askToReset(config, () => change(context, settings => settings.resetField(setting)), moved?.effect);
}

async function resetAll(context: CommandContext): Promise<CommandResult> {
  const manager = settingsOf(context);
  const block = identityChangeBlock(context.registry, DEFAULT_CONFIG);
  if (block) return failure(block);
  const changes = await manager.reset();
  // All of them, because defaults that were saved earlier may not have been applied.
  apply(context.registry, { ...manager.getConfig() }, 'Defaults saved');
  return notice(`Reset ${plural(Object.keys(changes).length, 'setting')}`);
}

export const configCommand: CommandSpec = {
  name: 'config',
  description: 'See and change settings',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'config' }) }),
    action({
      name: 'show',
      description: 'Show the settings: one, a group, the changed ones or all',
      args: [{ name: 'setting', optional: true, rest: true, complete: 'setting' }],
      run: ({ setting }, context) => show(setting, context),
    }),
    action({
      name: 'set',
      description: 'Change a setting',
      args: [{ name: 'setting=value', rest: true, complete: 'setting-assignment' }],
      run: ({ 'setting=value': assignment }, context) => set(assignment, context),
    }),
    action({
      name: 'reset',
      description: 'Put one setting or all of them back to the default',
      args: [{ name: 'setting', optional: true, complete: 'setting' }],
      run: ({ setting }, context) => reset(setting, context),
    }),
    action({ name: 'setup', description: 'Set up a model server, key and model', run: () => open({ kind: 'setup' }) }),
  ],
};
