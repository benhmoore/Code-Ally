import { DIFF_LAYOUT_VALUES, MOUSE_SUPPORT_VALUES, THEME_VALUES, type Config } from '../types/index.js';
import { MODEL_PROVIDERS } from './providers.js';
import { CONTEXT_SIZES, REASONING_EFFORT_API_VALUES } from './constants.js';
import { PERMISSION_MODES } from '../security/PermissionMode.js';

export function publicConfigPatch(config: Partial<Config>) {
  const patch = { ...config };
  for (const key of SECRET_CONFIG_KEYS) delete patch[key];
  return patch;
}

export const SECRET_CONFIG_KEYS = new Set<keyof Config>(['api_key', 'search_api_key', 'model_connections']);

export const CONFIG_SUGGESTIONS: Partial<Record<keyof Config, readonly unknown[]>> = {
  temperature: [null, 0, 0.3, 0.5, 0.7, 1],
  context_size: Object.values(CONTEXT_SIZES).filter(size => size >= CONTEXT_SIZES.MEDIUM),
  max_tokens: [2000, 4000, 7000, 10000, 16000],
  top_p: [null, 0.9, 0.95, 1],
  top_k: [null, 0, 20, 40],
  min_p: [null, 0, 0.05, 0.1],
  repeat_penalty: [null, 1, 1.1],
  prompt_cache_keepalive_minutes: [0, 10, 30, 60],
};

export const CONFIG_CHOICES: Partial<Record<keyof Config, readonly string[]>> = {
  permission_mode: PERMISSION_MODES,
  provider: MODEL_PROVIDERS.map(provider => provider.value),
  reasoning_effort: REASONING_EFFORT_API_VALUES,
  reviewer_effort: ['inherit', ...REASONING_EFFORT_API_VALUES],
  search_provider: ['none', 'brave', 'serper'],
  theme: THEME_VALUES,
  diff_display_theme: ['auto', 'dark', 'light', 'minimal'],
  diff_display_layout: DIFF_LAYOUT_VALUES,
  mouse_support: MOUSE_SUPPORT_VALUES,
  prompt_stability: ['auto', 'stable', 'adaptive'],
};

export interface ConfigNumberRule {
  minimum?: number;
  maximum?: number;
  integer?: boolean;
}

/** Valid numeric domains shared by setting validation and focused help. */
export const CONFIG_NUMBER_RULES: Partial<Record<keyof Config, ConfigNumberRule>> = {
  context_size: { minimum: 1, integer: true },
  max_tokens: { minimum: 1, integer: true },
  temperature: { minimum: 0, maximum: 2 },
  top_p: { minimum: 0, maximum: 1 },
  min_p: { minimum: 0, maximum: 1 },
  top_k: { minimum: 0, integer: true },
  repeat_penalty: { minimum: 0 },
  bash_timeout: { minimum: 1, integer: true },
  tool_call_activity_timeout: { minimum: 0, integer: true },
  prompt_cache_keepalive_minutes: { minimum: 0, maximum: 1440 },
  tool_call_max_retries: { minimum: 0, integer: true },
  dir_tree_max_depth: { minimum: 0, integer: true },
  dir_tree_max_files: { minimum: 1, integer: true },
  diff_display_max_file_size: { minimum: 1, integer: true },
  diff_display_context_lines: { minimum: 0, integer: true },
  tool_result_max_context_percent: { minimum: 0, maximum: 1 },
  tool_result_min_tokens: { minimum: 0, integer: true },
  read_max_tokens: { minimum: 1, integer: true },
};

export const CONFIG_CATEGORIES: Record<string, (keyof Config)[]> = {
  'Model settings': [
    'provider',
    'endpoint',
    'api_key',
    'model',
    'service_model',
    'context_size',
    'temperature',
    'max_tokens',
    'reasoning_effort',
    'model_efforts',
    'top_p',
    'top_k',
    'min_p',
    'repeat_penalty',
    'stop',
  ],
  'Execution settings': [
    'bash_timeout',
    'permission_mode',
    'reviewer_shadow',
    'reviewer_effort',
    'parallel_tools',
    'stream_responses',
    'tool_call_activity_timeout',
    'prompt_cache_keepalive_minutes',
    'refresh_model_prices',
    'prompt_stability',
  ],
  'File system settings': ['temp_directory'],
  'UI preferences': [
    'theme',
    'show_thinking_in_chat',
    'show_system_prompt_in_chat',
    'show_full_tool_output',
    'show_tool_parameters_in_chat',
    'enable_idle_messages',
    'enable_session_title_generation',
    'enable_terminal_hyperlinks',
    'show_image_previews',
    'mouse_support',
  ],
  'Tool call retry': [
    'tool_call_retry_enabled',
    'tool_call_max_retries',
    'tool_call_repair_attempts',
    'tool_call_verbose_errors',
  ],
  'Directory tree': ['dir_tree_enable', 'dir_tree_max_depth', 'dir_tree_max_files'],
  'Diff display': [
    'diff_display_enabled',
    'diff_display_max_file_size',
    'diff_display_context_lines',
    'diff_display_theme',
    'diff_display_layout',
    'diff_display_color_removed',
    'diff_display_color_added',
    'diff_display_color_modified',
  ],
  'Tool result truncation': ['tool_result_max_context_percent', 'tool_result_min_tokens'],
  'Read tool': ['read_max_tokens'],
  Setup: ['setup_completed'],
  'Search integration': ['search_provider', 'search_api_key'],
};

export const CONFIG_DESCRIPTIONS: Partial<Record<keyof Config, string>> = {
  // LLM Model Settings
  model: 'LLM model name',
  model_connections: 'Manage saved endpoints with /connections',
  service_model: 'Model for background services (titles, idle messages)',
  provider: 'Model provider',
  endpoint: 'Provider base URL',
  api_key: 'Provider API key (stored encrypted); Anthropic falls back to ANTHROPIC_API_KEY when unset',
  context_size:
    'Context window in tokens. Use at least 32768 for everyday coding; smaller windows are for stress testing.',
  temperature: 'Generation temperature override (unset uses model default)',
  max_tokens: 'Maximum response tokens. The request budget also reserves space for conversation and tools.',
  reasoning_effort:
    'Default reasoning effort for models without a saved choice: low, medium, high, xhigh or max. Transports clamp levels they cannot send.',
  model_efforts: 'Reasoning effort remembered per model; set with /model --effort or /model effort',
  top_p: 'Sampling probability cutoff (unset uses the model default)',
  top_k: 'Sampling candidate count (unset uses the model default)',
  min_p: 'Minimum token probability (unset uses the model default)',
  repeat_penalty: 'Repetition penalty override (unset uses the model default)',
  stop: 'JSON array of sequences that end generation',
  stream_responses: 'Stream model output as it arrives',


  // Execution Settings
  bash_timeout: 'Bash command timeout (seconds)',
  permission_mode: 'manual asks for approval; auto selectively reviews actions; allow-all admits ordinary non-shell work. Interactive shell review runs in auto and allow-all.',
  reviewer_effort: 'Automatic permission review effort on supported models. Inherit uses the current model setting.',
  reviewer_shadow: 'Observe primary model recommendations while keeping manual approval.',
  parallel_tools: 'Enable parallel tool execution',
  tool_call_activity_timeout: 'Agent no-tool activity timeout (seconds)',
  prompt_stability: 'Tool schemas and system prompt sent per request: stable sends every tool that fits from the start, only grows the tool list, and holds the system prompt fixed within a conversation checkpoint (later context changes arrive as a short reminder) so provider prompt caches stay valid; adaptive re-budgets tools and regenerates the system prompt every request for small local contexts; auto keeps a stable prefix on caching providers and discovers extension tools on demand',
  prompt_cache_keepalive_minutes: 'Minutes after the last model request to keep a provider prompt cache warm with cheap cache-read refreshes (0 disables; only providers with an expiring cache, such as Anthropic)',

  refresh_model_prices: 'Download public list prices daily for the session cost; only while an Anthropic or OpenAI Responses connection is enabled',

  // UI Preferences
  theme: 'Terminal background: auto asks the terminal; dark or light says which colors to use',
  show_thinking_in_chat: 'Show model thinking in chat',
  show_system_prompt_in_chat: 'Show system prompts in chat',
  show_full_tool_output: 'Show full tool output without truncation',
  show_tool_parameters_in_chat: 'Show tool parameters in chat',
  enable_idle_messages: 'Enable generated idle status messages',
  enable_session_title_generation: 'Enable generated session titles',
  enable_terminal_hyperlinks: 'Make file names and links clickable in supporting terminals',
  show_image_previews: 'Preview images in the prompt and conversation in supporting terminals',
  mouse_support: 'Mouse: always (default, wheel scrolls and drag copies), dialogs, or off (left to the terminal)',

  // Tool Call Retry
  tool_call_retry_enabled: 'Enable automatic tool-call retry',
  tool_call_max_retries: 'Maximum tool-call retries',
  tool_call_repair_attempts: 'Ask model to repair invalid tool calls',
  tool_call_verbose_errors: 'Show verbose tool-call errors',

  // File System Settings
  temp_directory: 'Temporary file directory',

  // Directory Tree
  dir_tree_enable: 'Enable directory tree generation',
  dir_tree_max_depth: 'Directory tree max depth',
  dir_tree_max_files: 'Directory tree max files',

  // Diff Display
  diff_display_enabled: 'Show file diffs',
  diff_display_max_file_size: 'Max diff file size (bytes)',
  diff_display_context_lines: 'Diff context lines',
  diff_display_theme: 'Diff theme',
  diff_display_layout: 'Diff layout: auto, unified or side-by-side',
  diff_display_color_removed: 'Removed line color, or auto to follow the theme',
  diff_display_color_added: 'Added line color, or auto to follow the theme',
  diff_display_color_modified: 'Color of the line above each change, or auto to follow the theme',

  // Tool Result Truncation
  tool_result_max_context_percent: 'Max context % per tool result',
  tool_result_min_tokens: 'Minimum tokens per result',
  read_max_tokens: 'Maximum tokens for read operations',
  setup_completed: 'Whether setup wizard has completed',
};

/** How a setting is called where its key is not needed: `API key`. */
export const settingName = (key: keyof Config): string =>
  key.replaceAll('_', ' ').replace(/\bapi\b/, 'API').replace(/^./, first => first.toUpperCase());

export function formatConfigValue(key: keyof Config, value: unknown): string {
  if (SECRET_CONFIG_KEYS.has(key) && value) return '[REDACTED]';
  // Among the settings that can be undefined, only the hooks are not for the model.
  if (value === undefined && key !== 'hooks') return '(model default)';
  if (value == null || value === '') return '(not set)';
  return typeof value === 'string' ? value : JSON.stringify(value);
}
