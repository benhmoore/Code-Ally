/** What can come next in a slash command, from its spec. */
import { basename, relative, sep } from 'node:path';
import { API_TIMEOUTS, MODEL_DEFAULT_EFFORT } from '../config/constants.js';
import { DEFAULT_CONFIG, CONFIG_TYPES, validateConfigValue } from '../config/defaults.js';
import {
  CONFIG_CHOICES, CONFIG_DESCRIPTIONS, CONFIG_SUGGESTIONS, formatConfigValue, INTERNAL_SETTINGS, SECRET_CONFIG_KEYS,
} from '../config/metadata.js';
import { connections } from '../config/modelConnections.js';
import { getModelProvider } from '../config/providers.js';
import { EFFORT_LEVELS, effortLabel } from '../config/reasoningEffort.js';
import { bareAction, slotAt, unquote } from '../agent/commands/parseArgs.js';
import type { ActionSpec, CompletionSource } from '../agent/commands/spec.js';
import { MCP_PRESETS } from '../mcp/MCPPresets.js';
import type { Config } from '../types/index.js';
import { formatDuration, formatRelativeTime } from '../utils/time.js';
import { formatError } from '../utils/errorUtils.js';
import { settle, type PathArgument, type Suggestion } from './completion.js';
import { logger } from './Logger.js';
import { discover, groupModels } from './modelCatalog.js';
import type { ServiceRegistry } from './ServiceRegistry.js';
import { SEPARATOR } from '../utils/format.js';

/** Enough to choose from. Typing more finds the rest. */
const MOST = 20;

export interface CommandCompletionContext {
  registry: ServiceRegistry;
  /** The conversation is one of an agent, where fewer commands apply. */
  child: boolean;
  /** Complete a path that starts at a position in the input. */
  completePath(typed: string, start: number, accepts: PathArgument): Promise<Suggestion[]>;
}

type Option = Omit<Suggestion, 'type'>;
/** The options for an argument. Typing narrows them down here only where it has to. */
type Completer = (typed: string, context: CommandCompletionContext & { start: number }) => Promise<Suggestion[]> | Suggestion[];

const startingWith = (typed: string, options: readonly Option[]): Suggestion[] =>
  options.filter(({ value }) => value.toLowerCase().startsWith(typed.toLowerCase())).map(option => ({ type: 'option', ...option }));

/** For names, of which one can remember any part. */
function containing(typed: string, options: readonly Option[], textOf = ({ value, insertText = '' }: Option) => `${value}\n${insertText}`): Suggestion[] {
  const wanted = unquote(typed).toLowerCase();
  return options.filter(option => textOf(option).toLowerCase().includes(wanted)).slice(0, MOST).map(option => ({ type: 'option', ...option }));
}

/** What the arguments of a command are split at cannot be in one, unless it is quoted. */
const quoted = (option: Option): Option => {
  const { value, insertText = value } = option;
  return /\s/.test(insertText) ? { ...option, insertText: `"${insertText}"` } : option;
};

const COMPLETERS: Record<CompletionSource, Completer> = {
  'added-directory': (typed, { registry }) =>
    containing(typed, (registry.get('additional_dirs_manager')?.getDisplayPaths() ?? []).map(value => ({ value }))),
  connection: (typed, { registry }) =>
    startingWith(typed, enabledConnections(registry).map(({ name, provider }) => quoted({ value: name, description: provider }))),
  directory: (typed, { start, completePath }) => completePath(typed, start, 'directory'),
  effort: typed => startingWith(typed, [MODEL_DEFAULT_EFFORT, ...EFFORT_LEVELS].map(value => ({ value, description: effortLabel(value) }))),
  'help-topic': (typed, { registry, child }) => {
    const commands = registry.getRequired('command_registry');
    const topics = new Map(commands.helpSections(child).map(({ name }) => [name.toLowerCase(), 'Topic']));
    for (const { name, description } of commands.list(child)) topics.set(name, description);
    return startingWith(typed.replace(/^\//, ''), [...topics].map(([value, description]) => ({ value, description }))
      .sort((a, b) => a.value.localeCompare(b.value)));
  },
  marketplace: async (typed, { registry }) =>
    containing(typed, (await registry.get('marketplace_manager')?.listMarketplaces() ?? []).map(({ name, description }) => quoted({ value: name, description }))),
  'marketplace-plugin': async (typed, { registry }) => {
    const available = await registry.get('marketplace_manager')?.listAvailablePlugins() ?? [];
    const isOnly = (name: string) => available.filter(plugin => plugin.name === name).length === 1;
    return containing(typed, available.map(({ marketplace, name, description }) =>
      quoted({ value: isOnly(name) ? name : `${marketplace}/${name}`, description })));
  },
  'mcp-preset': typed => startingWith(typed, Object.entries(MCP_PRESETS).map(([value, { description, needsPath }]) =>
    ({ value, description, complete: !needsPath }))),
  'mcp-server': (typed, { registry }) => {
    const servers = registry.get('mcp_server_manager');
    return containing(typed, (servers?.getConfiguredServers() ?? []).map(value => ({ value, description: servers!.getServerStatus(value).status })));
  },
  memory: async (typed, { registry }) =>
    containing(typed, (await registry.get('memory_service')?.list() ?? []).map(({ name, description }) => quoted({ value: name, description }))),
  model: async (typed, { registry }) => {
    const config = registry.get('config_manager')?.getConfig();
    if (!config) return [];
    return containing(typed, groupModels(await discover(config, undefined, API_TIMEOUTS.OLLAMA_MODEL_LIST_TIMEOUT))
      .map(([value, names]) => ({ value, description: names.join(', ') })));
  },
  objective: async (typed, { registry }) =>
    containing(typed, (await registry.get('run_supervisor')?.listResumableRuns() ?? [])
      .map(({ runId, objective, status }) => ({ value: objective, insertText: runId, description: status }))),
  path: (typed, context) => {
    // Files that Ally touched come first, until a path is typed.
    const recent = /[/\\]|^[.~]/.test(typed) ? [] : recentFiles(typed, context.registry);
    return recent.length ? settle(recent, typed) : context.completePath(typed, context.start, 'any');
  },
  plugin: (typed, { registry }) => containing(typed, (registry.get('plugin_manager')?.getInstalledPlugins() ?? [])
    .map(({ pluginName, enabled }) => quoted({ value: pluginName, description: enabled ? 'enabled' : 'disabled' }))),
  process: (typed, { registry }) => containing(typed, (registry.get('bash_process_manager')?.listProcesses() ?? [])
    .filter(({ status }) => status === 'running')
    .map(({ id, command, startTime }) => ({ value: command.replace(/\s+/g, ' '), insertText: id, description: `running ${formatDuration(Date.now() - startTime)}` }))),
  prompt: async (typed, { registry }) => {
    const prompts = await registry.get('prompt_library_manager')?.getPrompts() ?? [];
    const contents = new Map(prompts.map(({ id, content, tags = [] }) => [id, [content, ...tags].join('\n')]));
    return containing(typed, prompts.map(({ id, title, tags = [], createdAt }) =>
      ({ value: title, insertText: id, description: [formatRelativeTime(createdAt), ...tags].join(SEPARATOR) })),
    ({ value, insertText = '' }) => [value, insertText, contents.get(insertText)].join('\n'));
  },
  'scheduled-task': async (typed, { registry }) => containing(typed, (await registry.get('scheduled_task_manager')?.listCurrentProject() ?? [])
    .map(({ id, title, enabled }) => ({ value: title, insertText: id, description: enabled ? 'enabled' : 'disabled' }))),
  session: async (typed, { registry }) => containing(typed, (await registry.get('session_manager')?.getSessionsInfoByDirectory() ?? [])
    .filter(({ unreadable }) => !unreadable)
    .sort((a, b) => b.last_modified_timestamp - a.last_modified_timestamp)
    .map(({ session_id, display_name, last_modified_timestamp }) =>
      ({ value: display_name, insertText: session_id, description: formatRelativeTime(last_modified_timestamp) }))),
  setting: (typed, { registry }) => startingWith(typed, settings(registry)),
  'setting-assignment': async (typed, { registry }) => {
    const [, key, value] = /^(\w+)=(.*)$/s.exec(typed) ?? [];
    if (key === undefined || value === undefined) {
      return startingWith(typed, settings(registry).map(setting => ({ ...setting, insertText: `${setting.value}=`, continueInput: true })));
    }
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) return [];
    return (await valuesOf(key as keyof Config, value, registry)).map(suggestion => ({ ...suggestion, insertText: `${key}=${suggestion.value}` }));
  },
  skill: async (typed, { registry }) =>
    containing(typed, (await registry.get('skill_manager')?.listSkills() ?? []).map(({ name, description }) => ({ value: name, description }))),
};

function enabledConnections(registry: ServiceRegistry) {
  const config = registry.get('config_manager')?.getConfig();
  return config ? connections(config).filter(({ disabled }) => !disabled) : [];
}

function recentFiles(typed: string, registry: ServiceRegistry): Suggestion[] {
  const cwd = process.cwd();
  return (registry.get('file_interaction_tracker')?.getRecentFiles(10) ?? [])
    .map(file => file.startsWith(cwd + sep) ? relative(cwd, file) : file)
    .filter(file => `${basename(file)}\n${file}`.toLowerCase().includes(typed.toLowerCase()))
    .map(value => ({ value, description: 'Recent file', type: 'file' }));
}

function settings(registry: ServiceRegistry): Option[] {
  const manager = registry.get('config_manager');
  return (Object.keys(DEFAULT_CONFIG) as (keyof Config)[])
    // Connections have a page of their own.
    .filter(key => !INTERNAL_SETTINGS.has(key) && key !== 'model_connections')
    .map(key => ({
      value: key,
      description: CONFIG_DESCRIPTIONS[key] ?? `${CONFIG_TYPES[key]} setting`,
      currentValue: manager ? formatConfigValue(key, manager.getValue(key)) : undefined,
    }));
}

/** The values a setting can have, or examples of them. */
async function valuesOf(key: keyof Config, typed: string, registry: ServiceRegistry): Promise<Suggestion[]> {
  if (SECRET_CONFIG_KEYS.has(key)) return [];
  const config = registry.get('config_manager')?.getConfig();
  const choices = CONFIG_CHOICES[key];
  if (choices) {
    return startingWith(typed, choices.map(value =>
      ({ value, description: key === 'provider' ? getModelProvider(value as Config['provider']).label : undefined })));
  }
  if (CONFIG_TYPES[key] === 'boolean') {
    return startingWith(typed, [{ value: 'true', description: 'On' }, { value: 'false', description: 'Off' }]);
  }
  if (key === 'endpoint') {
    const suggested = getModelProvider(config?.provider).endpoint;
    return startingWith(typed, [...new Set([config?.endpoint, suggested])].flatMap(value =>
      value ? [{ value, description: value === config?.endpoint ? 'In use' : 'Default of the provider' }] : []));
  }
  if (key === 'model' || key === 'service_model') {
    const models = config ? groupModels(await discover(config, undefined, API_TIMEOUTS.OLLAMA_MODEL_LIST_TIMEOUT)) : [];
    return containing(typed, [
      ...(key === 'service_model' ? [{ value: 'null', description: 'Use the primary model' }] : []),
      ...models.map(([value, names]) => ({ value, description: names.join(', ') })),
    ]);
  }
  const examples = [config?.[key], DEFAULT_CONFIG[key], ...(CONFIG_SUGGESTIONS[key] ?? [])]
    .map(value => value === undefined ? 'null' : typeof value === 'string' ? value : JSON.stringify(value))
    .filter(value => value && validateConfigValue(key, parsed(value)).valid);
  return startingWith(typed, [...new Set(examples)].map(value => ({ value, description: 'Example' })));
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const isComplete = (action: ActionSpec | undefined): boolean => !!action && !(action.args ?? []).some(({ optional }) => !optional);

/** Suggestions for the input at the cursor. The name of the command starts at `prefix`, after the slash. */
export async function completeCommand(input: string, prefix: number, cursor: number, context: CommandCompletionContext): Promise<Suggestion[]> {
  const commands = context.registry.get('command_registry')?.list(context.child) ?? [];
  const nameEnd = prefix + /^\S*/.exec(input.slice(prefix))![0].length;
  const name = input.slice(prefix, nameEnd).toLowerCase();
  if (cursor <= nameEnd) {
    return commands.filter(command => command.name.startsWith(name)).map(command => ({
      value: command.name, label: `/${command.name}`, description: command.description, type: 'command', complete: isComplete(bareAction(command)),
    }));
  }
  const command = commands.find(command => command.name === name);
  if (!command) return [];

  const text = input.slice(nameEnd);
  const { start, end, action, arg, flags } = slotAt(command, text, cursor - nameEnd);
  const range = { replaceStart: nameEnd + start, replaceEnd: nameEnd + end };
  const typed = text.slice(start, end);
  const actions: Suggestion[] = action ? command.actions.filter(({ name }) => name?.startsWith(typed.toLowerCase())).map(spec => ({
    value: spec.name!, description: spec.description, type: 'command', complete: isComplete(spec),
  })) : [];
  const options = startingWith(typed, flags.map(flag => ({ value: `--${flag}` })));
  return [...actions, ...options, ...await valuesFor(arg?.complete, typed, { ...context, start: range.replaceStart })]
    .filter(({ value }, index, all) => all.findIndex(other => other.value === value) === index)
    .map(suggestion => ({ ...range, ...suggestion }));
}

/** Suggestions are a help only, so a source that fails has none. */
async function valuesFor(
  source: CompletionSource | readonly string[] | undefined, typed: string, context: CommandCompletionContext & { start: number },
): Promise<Suggestion[]> {
  if (!source) return [];
  if (typeof source !== 'string') return startingWith(typed, source.map(value => ({ value })));
  try {
    return await COMPLETERS[source](typed, context);
  } catch (error) {
    logger.debug(`[COMPLETION] No suggestions of the kind ${source}: ${formatError(error)}`);
    return [];
  }
}
