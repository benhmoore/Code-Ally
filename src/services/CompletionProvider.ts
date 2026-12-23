import { MODEL_DEFAULT_EFFORT } from '../config/constants.js';
import { EFFORT_LEVELS, effortLabel } from '../config/reasoningEffort.js';
import { discover, groupModels } from './modelCatalog.js';
import { connections } from '../config/modelConnections.js';
/**
 * CompletionProvider - Provides context-aware completions
 *
 * Features:
 * - Command completions for slash commands
 * - File path completions
 * - Fuzzy file path completions (@ syntax)
 * - Context-aware suggestions based on cursor position
 */

import { promises as fs } from 'fs';
import { dirname, basename } from 'path';
import path from 'path';
import * as os from 'os';
import { CONFIG_CHOICES, CONFIG_SUGGESTIONS, CONFIG_DESCRIPTIONS, SECRET_CONFIG_KEYS, formatConfigValue } from '../config/metadata.js';
import { getModelProvider } from '../config/providers.js';
import { ServiceRegistry } from './ServiceRegistry.js';
import { logger } from './Logger.js';
import { formatError } from '../utils/errorUtils.js';
import { CACHE_TIMEOUTS, BUFFER_SIZES, API_TIMEOUTS } from '../config/constants.js';
import { FuzzyFilePathMatcher, FuzzyMatchResult } from './FuzzyFilePathMatcher.js';
import { formatRelativeTime } from '../ui/utils/timeUtils.js';
import type { Config, SessionInfo } from '../types/index.js';
import { CommandRegistry } from '../agent/commands/CommandRegistry.js';
import type {
  CommandCompletionEnterBehavior,
  CommandMetadata,
  PathArgument,
  SubcommandEntry,
} from '../agent/commands/types.js';
import { listProviderModels } from '../llm/ProviderAdapter.js';
import { truncateAnsiToWidth } from '../utils/terminalText.js';
import { classifyPath } from '../utils/pathUtils.js';
import { parsePrompt } from '../ui/prompt/parsePrompt.js';

/**
 * Interface for ConfigManager methods used by CompletionProvider
 * This breaks the circular dependency between ConfigManager and CompletionProvider
 */
export interface IConfigManagerForCompletions {
  getValue<K extends keyof Config>(key: K): Config[K];
  getValue<K extends keyof Config>(key: K, defaultValue: Config[K]): Config[K];
}

export type CompletionType = 'command' | 'file' | 'directory' | 'option' | 'plugin';
export type CompletionEnterBehavior = CommandCompletionEnterBehavior;

export interface Completion {
  value: string;
  /** What the list shows, if not the value. */
  label?: string;
  description?: string;
  type: CompletionType;
  insertText?: string; // Text to insert (if different from value)
  currentValue?: string; // Current value for config options (displayed dimly)
  destructive?: boolean;
  enterBehavior?: CompletionEnterBehavior; // Slash-command behavior when accepted with Enter
  /** The part of the input it replaces. The prefix that selects a mode is never in it. */
  replaceStart: number;
  replaceEnd: number;
  /** The inserted value is an unfinished prefix (for example a directory or `key=`). */
  continueInput?: boolean;
  /** What is typed is valid as it stands, so Enter uses that rather than this suggestion. */
  settled?: boolean;
}

/** A completion of the word at the cursor, unless it says otherwise. */
type Suggestion = Omit<Completion, 'replaceStart' | 'replaceEnd'> & Partial<Pick<Completion, 'replaceStart' | 'replaceEnd'>>;

export interface CompletionContext {
  input: string;
  cursorPosition: number;
  wordStart: number;
  wordEnd: number;
  currentWord: string;
  lineStart: string;
}

function formatMentionPath(relativePath: string, isDirectory: boolean): string {
  const pathWithSuffix = isDirectory && !relativePath.endsWith('/')
    ? `${relativePath}/`
    : relativePath;

  return /\s/.test(pathWithSuffix) ? `@"${pathWithSuffix}"` : `@${pathWithSuffix}`;
}

/**
 * CompletionProvider service
 */
export class CompletionProvider {
  private configManager: IConfigManagerForCompletions | null = null;
  private commandNamesCache: string[] = [];
  private commandsCacheTime: number = 0;
  private readonly cacheTTL = CACHE_TIMEOUTS.COMPLETION_CACHE_TTL;
  private fuzzyMatcher: FuzzyFilePathMatcher;

  constructor(configManager?: IConfigManagerForCompletions, private readonly registry = CommandRegistry) {
    this.configManager = configManager || null;
    this.fuzzyMatcher = new FuzzyFilePathMatcher(process.cwd());
  }

  /**
   * Set the working directory for fuzzy file path matching (for testing)
   */
  setWorkingDirectory(workingDir: string): void {
    this.fuzzyMatcher.setRootDir(workingDir);
  }

  /**
   * Set the config manager (for late binding)
   */
  setConfigManager(configManager: IConfigManagerForCompletions): void {
    this.configManager = configManager;
  }

  /**
   * Get completions for the current input
   *
   * @param input - Full input string
   * @param cursorPosition - Cursor position in the input
   * @returns Array of completions
   */
  async getCompletions(input: string, cursorPosition: number, child = false): Promise<Completion[]> {
    const { mode, prefix } = parsePrompt(input);
    // The cursor is still in front of what the prefix selects.
    if (cursorPosition < prefix) return [];
    const context = this.parseContext(input, cursorPosition, prefix);
    const suggestions = mode === 'command' ? await this.getCommandCompletions(context, child)
      : mode === 'shell' ? await this.getBashCompletions(context)
        : mode === 'chat' && context.currentWord.startsWith('@') ? await this.getFuzzyFilePathCompletions(context) : [];
    return suggestions.map(suggestion => ({ replaceStart: context.wordStart, replaceEnd: context.wordEnd, ...suggestion }));
  }

  /**
   * Parse the input to understand completion context
   */
  private parseContext(input: string, cursorPosition: number, prefix: number): CompletionContext {
    let wordStart = cursorPosition;
    let wordEnd = cursorPosition;
    while (wordStart > prefix && !this.isWordBoundary(input[wordStart - 1]!)) wordStart--;
    while (wordEnd < input.length && !this.isWordBoundary(input[wordEnd]!)) wordEnd++;

    const currentWord = input.slice(wordStart, wordEnd);

    // Everything between the prefix and the cursor.
    const lineStart = input.slice(prefix, cursorPosition);

    return {
      input,
      cursorPosition,
      wordStart,
      wordEnd,
      currentWord,
      lineStart,
    };
  }

  /**
   * Check if character is a word boundary
   */
  private isWordBoundary(char: string): boolean {
    return /\s/.test(char);
  }

  /**
   * Get command completions
   */
  private async getCommandCompletions(context: CompletionContext, child: boolean): Promise<Suggestion[]> {
    // Split and filter out empty strings
    const parts = context.lineStart.trim().split(/\s+/).filter(p => p.length > 0);
    const command = '/' + (parts[0]?.toLowerCase() ?? '');
    const subcommand = parts[1]?.toLowerCase();

    // Count words in lineStart (including partial word at end)
    const hasTrailingSpace = /\s$/.test(context.lineStart);
    const wordCount = hasTrailingSpace ? parts.length + 1 : parts.length;

    // Complete main command (only word is command itself, possibly partial)
    if (wordCount <= 1) {
      const allCommands = this.registry.getAll(child);
      return allCommands
        .filter(meta => meta.name.slice(1).startsWith(context.currentWord.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(meta => ({
          value: meta.name.slice(1),
          label: meta.name,
          description: meta.description,
          type: 'command' as const,
          enterBehavior: this.getCommandEnterBehavior(meta),
          ...(meta.destructive && { destructive: true }),
        }));
    }

    if (child && !this.registry.getAll(true).some(meta => meta.name === command)) return [];
    const literals = wordCount === 2 ? this.getSubcommandCompletions(command, subcommand ?? '') : [];
    if (command === '/model' && this.configManager) {
      const get = this.configManager.getValue.bind(this.configManager);
      const config = { provider: get('provider'), endpoint: get('endpoint'), api_key: get('api_key'), model_connections: get('model_connections') };
      const prefix = context.currentWord.toLowerCase();
      if (parts[wordCount - 2] === '--effort' || (subcommand === 'effort' && wordCount === 3))
        return [MODEL_DEFAULT_EFFORT, ...EFFORT_LEVELS]
          .filter(level => level.startsWith(prefix))
          .map(level => ({ value: level, description: effortLabel(level), type: 'option' as const }));
      if (parts[wordCount - 2] === '--connection') return connections(config)
        .filter(c => !c.disabled && c.name.toLowerCase().startsWith(prefix))
        .map(c => ({ value: c.name, description: c.provider, type: 'option' as const }));
      const role = this.registry.getSubcommands(command).some(item =>
        item.name === subcommand || (subcommand && item.aliases?.includes(subcommand)));
      if (wordCount === 2 || (role && wordCount === 3)) {
        const models = groupModels(await discover(config, undefined, API_TIMEOUTS.OLLAMA_MODEL_LIST_TIMEOUT))
          .filter(([model]) => model.toLowerCase().includes(prefix) && !literals.some(item => item.value === model))
          .map(([value, names]) => ({ value, description: names.join(', '), type: 'option' as const }));
        return [...literals, ...models];
      }
    }

    if (literals.length && command !== '/prompt') return literals;

    // Complete shell IDs for /task kill (user typed "/task kill ")
    if (command === '/task' && subcommand === 'kill' && wordCount === 3) {
      return await this.getRunningProcessCompletions(context.currentWord);
    }

    // Complete config keys and values for /config set
    // Format: /config set key=value (no space between key and value)
    // Only while the cursor sits on that third word: once the token is finished
    // the same value would otherwise be offered again and re-inserted on Enter.
    if (command === '/config' && subcommand === 'set' && wordCount === 3) {
      const thirdPart = context.currentWord;

      // Check if user has typed key= (value completion) or just key (key completion)
      const equalsIndex = thirdPart.indexOf('=');
      if (equalsIndex === -1) {
        // No equals sign yet - complete key names
        return await this.getConfigKeyCompletions(context.currentWord);
      } else {
        // Has equals sign - complete values
        const configKey = thirdPart.slice(0, equalsIndex);
        const valuePrefix = thirdPart.slice(equalsIndex + 1);
        const completions = await this.getConfigValueCompletions(configKey, valuePrefix);

        // Transform completions to include key= prefix in insertText
        return completions.map(c => ({
          ...c,
          insertText: `${configKey}=${c.value}`,
        }));
      }
    }

    if (command === '/config' && subcommand === 'reset' && wordCount === 3) {
      return (await this.getConfigKeyCompletions(context.currentWord)).map(completion => ({
        ...completion, insertText: completion.value, continueInput: false,
      }));
    }

    const accepts = this.registry.get(command)?.completion?.path;
    if (accepts) {
      // Files the agent touched come first, until a path is typed.
      const recent = accepts === 'any' ? this.getRecentFileCompletions(context.currentWord) : [];
      return recent.length ? this.settle(recent, context.currentWord, accepts) : this.getFileCompletions(context, accepts);
    }

    // Complete additional directories for /remove-dir (user typed "/remove-dir ")
    if (command === '/remove-dir' && wordCount === 2) {
      return await this.getAdditionalDirectoryCompletions(context.currentWord);
    }

    // Complete session names for /resume (user typed "/resume ")
    if (command === '/resume' && wordCount === 2) {
      return await this.getSessionNameCompletions(context.currentWord);
    }

    // Complete subcommands and prompts for /prompt (user typed "/prompt ")
    if (command === '/prompt' && wordCount === 2) {
      return [...literals, ...await this.getPromptLibraryCompletions(context.currentWord)];
    }

    // Complete prompt IDs for /prompt delete (user typed "/prompt delete ")
    if (command === '/prompt' && subcommand === 'delete' && wordCount === 3) {
      return await this.getPromptLibraryCompletions(context.currentWord);
    }

    // Complete prompt IDs for /prompt edit (user typed "/prompt edit ")
    if (command === '/prompt' && subcommand === 'edit' && wordCount === 3) {
      return await this.getPromptLibraryCompletions(context.currentWord);
    }

    if (command === '/marketplace' && wordCount === 3 &&
        ['uninstall', 'enable', 'disable', 'update'].includes(subcommand ?? '')) {
      return this.getPluginNameCompletions(context.currentWord);
    }

    if (command === '/help' && wordCount === 2) {
      const topics = new Map<string, string>();
      for (const meta of this.registry.getAll(child)) topics.set(meta.name.slice(1), meta.description);
      for (const { name } of this.registry.helpSections(child)) {
        const key = name === 'Input Modes' ? 'input' : name.toLowerCase();
        if (!topics.has(key)) topics.set(key, name + (key === 'input' ? '' : ' commands'));
      }
      const prefix = (subcommand ?? '').replace(/^\//, '');
      return Array.from(topics, ([value, description]) => ({ value, description, type: 'command' as const }))
        .filter(topic => topic.value.startsWith(prefix))
        .sort((a, b) => a.value.localeCompare(b.value));
    }

    return [];
  }

  /**
   * Get Enter behavior for a top-level slash command completion.
   * Commands default to submit so simple commands execute directly on Enter.
   */
  private getCommandEnterBehavior(meta: CommandMetadata): CompletionEnterBehavior {
    if (meta.destructive) return 'insert';
    return meta.completion?.enterBehavior ?? 'submit';
  }

  /**
   * Get Enter behavior for a subcommand completion.
   * Subcommands with required argument hints keep the command in the input.
   */
  private getSubcommandEnterBehavior(subcommand: SubcommandEntry): CompletionEnterBehavior {
    if (subcommand.destructive) return 'insert';
    if (subcommand.completion?.enterBehavior) {
      return subcommand.completion.enterBehavior;
    }

    return this.hasRequiredArgs(subcommand.args) ? 'insert' : 'submit';
  }

  private hasRequiredArgs(args?: string): boolean {
    return Boolean(args && /<[^>]+>/.test(args));
  }

  private toSubcommandCompletion(subcommand: SubcommandEntry): Suggestion {
    return {
      value: subcommand.name,
      ...(subcommand.destructive && { destructive: true }),
      description: subcommand.description,
      type: 'command',
      enterBehavior: this.getSubcommandEnterBehavior(subcommand),
    };
  }

  private getSubcommandCompletions(commandName: string, prefix: string): Suggestion[] {
    return this.registry.getSubcommands(commandName)
      .filter(sub => /^[a-z]/i.test(sub.name) && sub.name.startsWith(prefix))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(sub => this.toSubcommandCompletion(sub));
  }

  /**
   * Get running process completions for /task kill command
   */
  private async getRunningProcessCompletions(prefix: string): Promise<Suggestion[]> {
    try {
      const { ServiceRegistry } = await import('./ServiceRegistry.js');
      const registry = ServiceRegistry.getInstance();
      const processManager = registry.get('bash_process_manager');

      if (!processManager || typeof (processManager as any).listProcesses !== 'function') {
        return [];
      }

      const allProcesses = (processManager as any).listProcesses();
      const runningProcesses = allProcesses.filter((p: any) => p.status === 'running');

      if (runningProcesses.length === 0) {
        return [];
      }

      // Filter by prefix (allow matching full ID or short ID)
      const matches = runningProcesses.filter((proc: any) => {
        const shortId = proc.id.startsWith('shell-')
          ? proc.id.substring(6, 14) // First 8 digits after "shell-"
          : proc.id;
        return proc.id.includes(prefix) || shortId.includes(prefix);
      });

      const now = Date.now();

      // Map to completions with helpful descriptions
      return matches.map((proc: any) => {
        const { formatDuration } = require('../ui/utils/timeUtils.js');
        const elapsed = formatDuration(now - proc.startTime);
        const shortId = proc.id.startsWith('shell-')
          ? proc.id.substring(6, 14)
          : proc.id;

        return {
          value: shortId,
          description: `${truncateAnsiToWidth(proc.command, 40)} · ${elapsed}`,
          type: 'option' as const,
          insertText: proc.id, // Insert full ID
        };
      });
    } catch (error) {
      logger.debug(`Unable to get running process completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get session name completions for /resume command
   */
  private async getSessionNameCompletions(prefix: string): Promise<Suggestion[]> {
    try {
      const { ServiceRegistry } = await import('./ServiceRegistry.js');
      const registry = ServiceRegistry.getInstance();
      const sessionManager = registry.get('session_manager');

      if (!sessionManager) {
        return [];
      }

      const sessions = await (sessionManager as any).getSessionsInfoByDirectory();

      // Sort by most recent first
      const sorted = sessions
        .sort((a: SessionInfo, b: SessionInfo) => b.last_modified_timestamp - a.last_modified_timestamp)
        .filter((s: SessionInfo) => s.display_name.toLowerCase().includes(prefix.toLowerCase()))
        .slice(0, 20);

      return sorted.map((session: SessionInfo) => ({
        value: session.display_name,
        description: `(${formatRelativeTime(session.last_modified_timestamp)})`,
        type: 'option' as const,
        insertText: session.session_id,
      }));
    } catch (error) {
      logger.debug(`Unable to get session completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get additional directory completions for /remove-dir command
   */
  private async getAdditionalDirectoryCompletions(prefix: string): Promise<Suggestion[]> {
    try {
      const { ServiceRegistry } = await import('./ServiceRegistry.js');
      const registry = ServiceRegistry.getInstance();
      const additionalDirsManager = registry.get('additional_dirs_manager');

      if (!additionalDirsManager || typeof (additionalDirsManager as any).getDisplayPaths !== 'function') {
        return [];
      }

      const directories = (additionalDirsManager as any).getDisplayPaths();

      if (!directories || directories.length === 0) {
        return [];
      }

      // Filter by prefix
      const matches = directories.filter((dir: string) =>
        dir.toLowerCase().includes(prefix.toLowerCase())
      );

      return matches.map((dir: string) => ({
        value: dir,
        description: 'Additional directory',
        type: 'directory' as const,
      }));
    } catch (error) {
      logger.debug(`Unable to get additional directory completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get recent file completions for /open command
   *
   * Returns recently touched files from the FileInteractionTracker.
   * Falls back to empty array if no recent files or if user is typing a path.
   */
  private getRecentFileCompletions(prefix: string): Suggestion[] {
    try {
      // If user is typing a path (has separator or starts with . or ~), use file completions instead
      if (prefix && (prefix.includes('/') || prefix.includes('\\') || prefix.startsWith('.') || prefix.startsWith('~'))) {
        return [];
      }

      const registry = ServiceRegistry.getInstance();
      const tracker = registry.get('file_interaction_tracker');

      if (!tracker) {
        return [];
      }

      const recentFiles = tracker.getRecentFiles(10);
      if (recentFiles.length === 0) {
        return [];
      }

      const cwd = process.cwd();
      const lowerPrefix = prefix.toLowerCase();

      // Filter and format recent files
      return recentFiles
        .filter(filePath => {
          if (!prefix) return true;
          // Match against filename or relative path
          const relativePath = filePath.startsWith(cwd + path.sep)
            ? path.relative(cwd, filePath)
            : filePath;
          const fileName = path.basename(filePath);
          return fileName.toLowerCase().includes(lowerPrefix) ||
                 relativePath.toLowerCase().includes(lowerPrefix);
        })
        .map(filePath => {
          // Show relative path if within cwd, otherwise absolute
          const displayPath = filePath.startsWith(cwd + path.sep)
            ? path.relative(cwd, filePath)
            : filePath;
          return {
            value: displayPath,
            description: 'Recent file',
            type: 'file' as const,
          };
        });
    } catch (error) {
      logger.debug(`Unable to get recent file completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get prompt completions for /prompt command
   */
  private async getPromptLibraryCompletions(prefix: string): Promise<Suggestion[]> {
    try {
      const { ServiceRegistry } = await import('./ServiceRegistry.js');
      const registry = ServiceRegistry.getInstance();
      const promptLibraryManager = registry.getPromptLibraryManager();

      if (!promptLibraryManager) {
        return [];
      }

      const prompts = await promptLibraryManager.getPrompts();
      const lowerPrefix = prefix.toLowerCase();

      // Filter by title, content, ID, or tags matching prefix
      const filtered = prompts.filter((p: any) => {
        const titleMatch = p.title.toLowerCase().includes(lowerPrefix);
        const contentMatch = p.content.toLowerCase().includes(lowerPrefix);
        const idMatch = p.id.toLowerCase().includes(lowerPrefix);
        const tagsMatch = p.tags && p.tags.some((tag: string) => tag.toLowerCase().includes(lowerPrefix));

        return titleMatch || contentMatch || idMatch || tagsMatch;
      });

      // Sort by most recent first (already sorted by getPrompts, but ensure)
      const sorted = filtered.slice(0, 20); // Limit to 20 results

      return sorted.map((prompt: any) => {
        // Determine what matched for better user feedback
        const titleMatch = prompt.title.toLowerCase().includes(lowerPrefix);
        const contentMatch = prompt.content.toLowerCase().includes(lowerPrefix);
        const tagsMatch = prompt.tags && prompt.tags.some((tag: string) => tag.toLowerCase().includes(lowerPrefix));

        let matchIndicator = '';
        if (!titleMatch && contentMatch) {
          matchIndicator = ' (content match)';
        } else if (!titleMatch && tagsMatch) {
          matchIndicator = ' (tag match)';
        }

        const timeStr = formatRelativeTime(prompt.createdAt);
        const tagsStr = prompt.tags && prompt.tags.length > 0 ? ` · ${prompt.tags.join(', ')}` : '';

        return {
          value: prompt.title,
          description: `${timeStr}${tagsStr}${matchIndicator}`,
          type: 'option' as const,
          insertText: prompt.id,
        };
      });
    } catch (error) {
      logger.debug(`Unable to get prompt library completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get plugin name completions
   */
  private async getPluginNameCompletions(prefix: string): Promise<Suggestion[]> {
    try {
      const { ServiceRegistry } = await import('./ServiceRegistry.js');
      const registry = ServiceRegistry.getInstance();
      const pm = registry.get('plugin_manager');
      if (!pm) return [];

      const installed = pm.getInstalledPlugins() as Array<{ pluginName: string; pluginKey: string; enabled: boolean }>;
      return installed
        .filter((p: { pluginName: string }) => p.pluginName.startsWith(prefix))
        .map((p: { pluginName: string; enabled: boolean }) => ({
          value: p.pluginName,
          description: p.enabled ? 'Plugin (enabled)' : 'Plugin (disabled)',
          type: 'plugin' as const,
        }));
    } catch (error) {
      logger.debug(`Unable to get plugin completions: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get configuration value completions for a given key
   */
  private async getConfigValueCompletions(key: string, prefix: string): Promise<Suggestion[]> {
    // Import config types dynamically
    const { DEFAULT_CONFIG, CONFIG_TYPES } = await import('../config/defaults.js');

    // Check if this is a valid config key
    if (!(key in DEFAULT_CONFIG)) {
      return [];
    }

    const type = CONFIG_TYPES[key as keyof typeof CONFIG_TYPES];
    if (SECRET_CONFIG_KEYS.has(key as keyof Config)) return [];

    const choices = CONFIG_CHOICES[key as keyof Config];
    if (choices) {
      return choices.filter(value => value.startsWith(prefix.toLowerCase())).map(value => ({
        value,
        description: key === 'provider' ? getModelProvider(value as Config['provider']).label : value,
        type: 'option' as const,
      }));
    }

    if (key === 'endpoint') {
      const current = this.configManager?.getValue('endpoint');
      const suggested = getModelProvider(this.configManager?.getValue('provider')).endpoint;
      return [...new Set([current, suggested])].filter((value): value is string => !!value && value.startsWith(prefix))
        .map(value => ({ value, description: value === current ? 'Current endpoint' : 'Provider default', type: 'option' as const }));
    }

    // Boolean values
    if (type === 'boolean') {
      const boolValues = ['true', 'false'];
      return boolValues
        .filter(val => val.startsWith(prefix))
        .map(val => ({
          value: val,
          description: val === 'true' ? 'Enable' : 'Disable',
          type: 'option' as const,
        }));
    }

    // Model field - fetch from the configured provider when discovery is supported.
    if (key === 'model' || key === 'service_model') {
      const models = await this.getProviderModels();
      return [...(key === 'model' ? [] : ['null']), ...models]
        .filter(model => model.toLowerCase().includes(prefix.toLowerCase()))
        .map(model => ({
          value: model,
          description: model === 'null' ? 'Use primary model' : 'Provider model',
          type: 'option' as const,
        }));
    }

    const current = this.configManager?.getValue(key as keyof Config);
    const defaults = DEFAULT_CONFIG[key as keyof Config];
    const { validateConfigValue } = await import('../config/defaults.js');
    const values = [current, defaults, ...(CONFIG_SUGGESTIONS[key as keyof Config] ?? [])];
    return [...new Set(values.map(value => value === undefined ? 'null' : typeof value === 'string' ? value : JSON.stringify(value)))]
      .filter((value): value is string => {
        if (!value || !value.startsWith(prefix)) return false;
        let parsed: unknown = value;
        try { parsed = JSON.parse(value); } catch { /* plain string */ }
        return validateConfigValue(key as keyof Config, parsed).valid;
      })
      .map(value => ({ value, description: 'Configured or suggested value', type: 'option' as const }));
  }

  /**
   * Get available models from the configured provider.
   */
  private async getProviderModels(): Promise<string[]> {
    try {
      // Get endpoint from config
      if (!this.configManager || typeof this.configManager.getValue !== 'function') {
        return [];
      }

      const endpoint = this.configManager.getValue('endpoint');
      if (!endpoint) {
        return [];
      }

      const result = await listProviderModels({
        provider: this.configManager.getValue('provider'),
        endpoint,
        api_key: this.configManager.getValue('api_key'),
      }, API_TIMEOUTS.OLLAMA_MODEL_LIST_TIMEOUT);
      return result.models.map((model) => model.name);
    } catch (error) {
      logger.debug(`Unable to fetch provider models: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get configuration key completions
   */
  private async getConfigKeyCompletions(prefix: string): Promise<Suggestion[]> {
    // Import config types dynamically
    const { DEFAULT_CONFIG, CONFIG_TYPES } = await import('../config/defaults.js');

    const configKeys = Object.keys(DEFAULT_CONFIG) as Array<keyof typeof DEFAULT_CONFIG>;

    // Group keys by category for better descriptions


    return configKeys
      .filter(key => key.startsWith(prefix) && key !== 'setup_completed' && key !== 'model_connections') // Hide internal keys
      .map(key => {
        const baseDescription = CONFIG_DESCRIPTIONS[key] || `${CONFIG_TYPES[key]} setting`;

        // Get current value if config manager is available
        let currentValue: string | undefined;
        if (this.configManager && typeof this.configManager.getValue === 'function') {
          try {
            const value = this.configManager.getValue(key);
            currentValue = formatConfigValue(key, value);
          } catch {
            // If we can't get the value, leave it undefined
          }
        }

        return {
          value: key,
          description: baseDescription,
          type: 'option' as const,
          currentValue,
          insertText: `${key}=`, // Add = suffix for immediate value entry
          continueInput: true,
        };
      });
  }

  /**
   * Get bash completions (for !bash syntax)
   */
  private async getBashCompletions(context: CompletionContext): Promise<Suggestion[]> {
    const parts = context.lineStart.split(/\s+/).filter(p => p.length > 0);

    // Count words (including partial word at cursor)
    const hasTrailingSpace = /\s$/.test(context.lineStart);
    const wordCount = hasTrailingSpace ? parts.length + 1 : parts.length;

    // Enter runs what is typed: another command is not a completion of it.
    const settled = (suggestions: Suggestion[]) => suggestions.map(suggestion => ({ ...suggestion, settled: true }));

    if (wordCount === 0) return [];
    // First word - complete command name from PATH
    if (wordCount === 1) return settled(await this.getCommandNameCompletions(parts[0] ?? ''));

    // Subsequent words - complete file paths
    // Check if current word looks like a file path or is empty
    if (this.looksLikeFilePath(context.currentWord) || context.currentWord === '') {
      return settled(await this.getFileCompletions(context));
    }

    return [];
  }

  /**
   * Get command name completions from PATH
   */
  private async getCommandNameCompletions(prefix: string): Promise<Suggestion[]> {
    const commandNames = await this.getCommandNames();
    return commandNames
      .filter(name => name.startsWith(prefix))
      .map(name => ({
        value: name,
        description: 'Command',
        type: 'command' as const,
      }));
  }

  /**
   * Get fuzzy file path completions (for @filepath syntax)
   *
   * Uses fuzzy matching to find files that match the query string after the @ symbol.
   * Results are sorted by relevance score, with bonuses for recent files and proximity.
   *
   * @param context - Completion context containing the current word and cursor position
   * @returns Array of file path completions sorted by relevance
   */
  private async getFuzzyFilePathCompletions(context: CompletionContext): Promise<Suggestion[]> {
    try {
      // Strip the @ prefix from the query
      const query = context.currentWord.slice(1);

      // If query is empty, return empty results
      if (!query || query.trim().length === 0) {
        return [];
      }

      // Search for matching files using fuzzy matcher
      const results: FuzzyMatchResult[] = await this.fuzzyMatcher.search(query);

      // Map results to Completion format
      return this.settle(results.map(result => ({
        value: result.filename, // Show just the filename in left label
        description: dirname(result.relativePath), // Show directory in right label
        type: result.isDirectory ? ('directory' as const) : ('file' as const),
        insertText: formatMentionPath(result.relativePath, result.isDirectory),
        continueInput: false,
      })), query);
    } catch (error) {
      logger.debug(`Fuzzy file path completion failed: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get file path completions
   */
  private async getFileCompletions(context: CompletionContext, accepts: PathArgument = 'any'): Promise<Suggestion[]> {
    try {
      let path = context.currentWord;

      // If path ends with /, user has completed a directory name
      // Show contents of that directory instead of filtering by name
      const endsWithSlash = path.endsWith('/');
      if (endsWithSlash && path.length > 1) {
        path = path.slice(0, -1); // Remove trailing slash for processing
      }

      // Resolve relative paths
      let baseDir: string;
      let searchPattern: string;

      if (endsWithSlash) {
        // User typed trailing slash - show contents of this directory
        if (path.startsWith('/')) {
          // Absolute path: /foo/bar/ -> show contents of /foo/bar
          baseDir = path || '/';
        } else if (path.startsWith('~')) {
          // Home directory: ~/foo/ -> show contents of ~/foo
          const homedir = os.homedir();
          baseDir = path.replace('~', homedir);
        } else {
          // Relative path: src/ -> show contents of src
          baseDir = path || '.';
        }
        searchPattern = ''; // Show all entries in the directory
      } else {
        // User is typing - show completions that match partial name
        if (path.startsWith('/')) {
          // Absolute path
          baseDir = dirname(path) || '/';
          searchPattern = basename(path);
        } else if (path.startsWith('~')) {
          // Home directory
          const homedir = os.homedir();
          const expandedPath = path.replace('~', homedir);
          baseDir = dirname(expandedPath);
          searchPattern = basename(expandedPath);
        } else {
          // Relative path - check if it contains a separator
          const hasSeparator = path.includes('/') || path.includes('\\');
          baseDir = hasSeparator ? dirname(path) : '.';
          searchPattern = basename(path);
        }
      }

      // Read directory
      const entries = await fs.readdir(baseDir, { withFileTypes: true });

      // Filter and map to completions
      const completions: Suggestion[] = [];
      const lastSeparator = Math.max(
        context.currentWord.lastIndexOf('/'),
        context.currentWord.lastIndexOf('\\')
      );
      const replaceStart = context.wordStart + lastSeparator + 1;

      for (const entry of entries) {
        if (entry.name.startsWith(searchPattern) || searchPattern === '') {
          const isDir = entry.isDirectory() || (entry.isSymbolicLink() && classifyPath(`${baseDir}/${entry.name}`) === 'directory');
          // Only a directory leads anywhere when one is asked for.
          if (accepts === 'directory' && !isDir) continue;

          completions.push({
            value: isDir ? `${entry.name}/` : entry.name,
            description: isDir ? 'Directory' : 'File',
            type: isDir ? 'directory' : 'file',
            insertText: isDir ? `${entry.name}/` : entry.name,
            replaceStart,
            replaceEnd: context.wordEnd,
            continueInput: isDir,
          });
        }
      }

      // Sort: directories first, then alphabetically
      completions.sort((a, b) => {
        const aIsDir = a.description === 'Directory';
        const bIsDir = b.description === 'Directory';

        if (aIsDir && !bIsDir) return -1;
        if (!aIsDir && bIsDir) return 1;
        return a.value.localeCompare(b.value);
      });

      return this.settle(completions.slice(0, BUFFER_SIZES.MAX_COMPLETION_RESULTS), context.currentWord, accepts);
    } catch (error) {
      // Directory doesn't exist or can't be read - this is expected for new installations
      logger.debug(`Unable to read command directory: ${formatError(error)}`);
      return [];
    }
  }

  /** Leave Enter to the typed path once that is one the argument can be. */
  private settle(suggestions: Suggestion[], typed: string, accepts: PathArgument = 'any'): Suggestion[] {
    const kind = typed && classifyPath(typed);
    return kind && (accepts === 'any' || kind === accepts)
      ? suggestions.map(suggestion => ({ ...suggestion, settled: true })) : suggestions;
  }

  /**
   * Get list of available command names from PATH
   */
  private async getCommandNames(): Promise<string[]> {
    // Use cache if fresh
    const now = Date.now();
    if (this.commandNamesCache.length > 0 && now - this.commandsCacheTime < this.cacheTTL) {
      return this.commandNamesCache;
    }

    try {
      const pathEnv = process.env.PATH || '';
      const pathDirs = pathEnv.split(':').filter(dir => dir.length > 0);
      const commandSet = new Set<string>();

      // Read each directory in PATH
      for (const dir of pathDirs) {
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true });

          for (const entry of entries) {
            // Only add executable files
            if (entry.isFile()) {
              try {
                // Check if file is executable by attempting to stat with mode check
                const filePath = `${dir}/${entry.name}`;
                const stats = await fs.stat(filePath);
                // Check for executable permission (user, group, or other)
                const isExecutable = (stats.mode & 0o111) !== 0;

                if (isExecutable) {
                  commandSet.add(entry.name);
                }
              } catch {
                // Skip files we can't stat
              }
            }
          }
        } catch {
          // Skip directories we can't read
        }
      }

      this.commandNamesCache = Array.from(commandSet).sort();
      this.commandsCacheTime = now;

      return this.commandNamesCache;
    } catch (error) {
      logger.debug(`Unable to read PATH directories: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Check if string looks like a file path
   */
  private looksLikeFilePath(str: string): boolean {
    if (!str) return false;

    // Absolute path
    if (str.startsWith('/')) return true;

    // Home directory
    if (str.startsWith('~')) return true;

    // Relative path with separator (check for both / and \)
    if (str.includes('/') || str.includes('\\')) return true;

    // Current or parent directory
    if (str.startsWith('.') || str.startsWith('..')) return true;

    return false;
  }

  /**
   * Invalidate command cache
   */
  invalidateCommandCache(): void {
    this.commandNamesCache = [];
    this.commandsCacheTime = 0;
  }


  /**
   * Get available slash commands
   */
  getSlashCommands(): Array<{ name: string; description: string }> {
    return this.registry.getAll().map(meta => ({
      name: meta.name,
      description: meta.description,
    }));
  }
}
