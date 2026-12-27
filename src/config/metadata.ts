import { DIFF_LAYOUT_VALUES, MOUSE_SUPPORT_VALUES, THEME_VALUES, type Config } from '../types/index.js';
import { MODEL_PROVIDERS } from './providers.js';
import { CONTEXT_SIZES, REASONING_EFFORT_API_VALUES } from './constants.js';
import { EFFORT_LEVELS } from './reasoningEffort.js';
import { PERMISSION_MODE_LABELS, PERMISSION_MODES } from '../security/PermissionMode.js';
import { fileSize, plural } from '../utils/format.js';
import { SEARCH_PROVIDER_INFO } from '../types/integration.js';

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
  diff_display_max_file_size: { minimum: 1, integer: true },
  diff_display_context_lines: { minimum: 0, integer: true },
  tool_result_max_context_percent: { minimum: 0, maximum: 100 },
  tool_result_min_tokens: { minimum: 0, integer: true },
};

/** What a number counts. It is written with the value, and not in the name or the description. */
type ConfigUnit = 'token' | 'second' | 'minute' | 'line' | 'byte' | 'percent';
export const CONFIG_UNITS: Partial<Record<keyof Config, ConfigUnit>> = {
  context_size: 'token',
  max_tokens: 'token',
  bash_timeout: 'second',
  tool_call_activity_timeout: 'second',
  prompt_cache_keepalive_minutes: 'minute',
  diff_display_max_file_size: 'byte',
  diff_display_context_lines: 'line',
  tool_result_max_context_percent: 'percent',
  tool_result_min_tokens: 'token',
};

/** Numbers that turn something off when they are 0. */
const OFF_AT_ZERO: ReadonlySet<keyof Config> = new Set(['tool_call_activity_timeout', 'prompt_cache_keepalive_minutes']);

/** Every setting there is to change, by what it is about. */
export const CONFIG_CATEGORIES: Record<string, (keyof Config)[]> = {
  Model: [
    'model_connections',
    'provider',
    'endpoint',
    'api_key',
    'model',
    'service_model',
    'context_size',
    'max_tokens',
    'reasoning_effort',
    'model_efforts',
    'temperature',
    'top_p',
    'top_k',
    'min_p',
    'repeat_penalty',
    'stop',
    'stream_responses',
    'prompt_stability',
    'prompt_cache_keepalive_minutes',
    'refresh_model_prices',
  ],
  'Tools and permissions': [
    'permission_mode',
    'reviewer_effort',
    'reviewer_shadow',
    'parallel_tools',
    'bash_timeout',
    'tool_call_activity_timeout',
    'tool_result_max_context_percent',
    'tool_result_min_tokens',
    'temp_directory',
    'hooks',
  ],
  Interface: [
    'theme',
    'mouse_support',
    'show_thinking_in_chat',
    'show_system_prompt_in_chat',
    'show_full_tool_output',
    'show_tool_parameters_in_chat',
    'show_image_previews',
    'enable_terminal_hyperlinks',
    'enable_session_title_generation',
  ],
  Diffs: [
    'diff_display_enabled',
    'diff_display_layout',
    'diff_display_context_lines',
    'diff_display_theme',
    'diff_display_max_file_size',
    'diff_display_color_added',
    'diff_display_color_removed',
    'diff_display_color_modified',
  ],
  'Web search': ['search_provider', 'search_api_key'],
};

/** Kept by Ally itself, so there is nothing for anyone to set. */
export const INTERNAL_SETTINGS: ReadonlySet<keyof Config> = new Set(['setup_completed']);

/** What a setting does, for someone who has not met it before. Lists have room for two lines of it. */
export const CONFIG_DESCRIPTIONS: Readonly<Record<keyof Config, string>> = {
  // Model
  model_connections: 'The model servers that Ally can use, and their backups',
  provider: 'The kind of server the primary model is on',
  endpoint: 'The address of the model server',
  api_key: 'The key for the model server. It is stored encrypted. Without one, OpenAI Responses uses OPENAI_API_KEY at api.openai.com and Anthropic uses ANTHROPIC_API_KEY.',
  model: 'The model that Ally works with',
  service_model: 'The model for small jobs in the background, such as titles and summaries',
  context_size: 'How much of a conversation the model can see at once. Use at least 32768 for everyday coding. A smaller one is for stress testing.',
  max_tokens: 'The longest answer the model may give in one go',
  reasoning_effort: 'How much a model thinks before it answers, unless another effort was chosen for that model. A server that lacks a level uses the nearest one.',
  model_efforts: 'The reasoning effort chosen for each model, with /model effort',
  temperature: 'How much answers vary. Lower is more predictable.',
  top_p: 'Choose only among the likeliest words that together reach this probability',
  top_k: 'Choose only among this many of the likeliest words',
  min_p: 'Leave out words that are less likely than this, compared with the likeliest one',
  repeat_penalty: 'How strongly the model avoids repeating itself. 1 does nothing.',
  stop: 'Texts that end an answer when the model writes them, such as ["END"]',
  stream_responses: 'Show an answer while it is being written',
  prompt_stability: 'Stable keeps the start of every request the same, so that a server can reuse it. Adaptive rebuilds it each time to save context. Auto decides by the server.',
  prompt_cache_keepalive_minutes: 'How long after the last request to keep what the server has read ready for the next one. Only for servers that would forget it, such as Anthropic.',
  refresh_model_prices: 'Download public prices once a day to work out what a session costs. Only while an Anthropic or OpenAI Responses connection is enabled.',

  // Tools and permissions
  permission_mode: 'Manual asks before every change. Auto has the model review it and asks when in doubt. Allow-all asks only before the most dangerous commands.',
  reviewer_effort: 'How much the model thinks when it reviews an action in Auto',
  reviewer_shadow: 'Show what the automatic review would decide, but keep asking you. It has no effect in Manual.',
  parallel_tools: 'Run tools at the same time when they do not depend on each other',
  bash_timeout: 'How long to wait for a shell command, unless the model asks for another time',
  tool_call_activity_timeout: 'Stop an agent that has neither used a tool nor written anything for this long',
  tool_result_max_context_percent: 'How much of the free context one tool result may take. The rest is cut off.',
  tool_result_min_tokens: 'What a tool result may always take, however full the context is',
  temp_directory: 'The folder for temporary files, which Ally may use as well as the project',
  hooks: 'Your own commands that run on events, such as before a tool is used',

  // Interface
  theme: 'Which background the colors are for. Auto asks the terminal.',
  mouse_support: 'When Ally uses the mouse. Always lets the wheel scroll and dragging copy, dialogs only while one is open, and off leaves it to the terminal.',
  show_thinking_in_chat: 'Show what the model thinks before it answers',
  show_system_prompt_in_chat: 'Show the instructions that an agent starts with',
  show_full_tool_output: 'Show everything a tool returns, without shortening it',
  show_tool_parameters_in_chat: 'Show what each tool was called with',
  show_image_previews: 'Show images in the prompt and the conversation, in terminals that can draw them',
  enable_terminal_hyperlinks: 'Open files and links with a click, in terminals that can',
  enable_session_title_generation: 'Name each session after what it is about',

  // Diffs
  diff_display_enabled: 'Show changes to files in the conversation. A request to approve one always shows it.',
  diff_display_layout: 'Old and new below each other or side by side. Auto uses two columns where there is room.',
  diff_display_context_lines: 'How much to show around each change',
  diff_display_theme: 'The colors of the code in a diff. Minimal has none.',
  diff_display_max_file_size: 'Larger files are shown without colors in the code, which would take too long',
  diff_display_color_added: 'A color, such as green, or "on green" for the background. Auto follows the theme.',
  diff_display_color_removed: 'A color, such as red, or "on red" for the background. Auto follows the theme.',
  diff_display_color_modified: 'A color, such as cyan, or "on cyan" for the background. Auto follows the theme.',

  // Web search
  search_provider: 'The service that web searches go to',
  search_api_key: 'The key for the search provider. It is stored encrypted.',
  setup_completed: 'First setup is done',
};

/** The names that cannot be read off the key. Each has to make sense on its own, in a search or a message. */
const SETTING_NAMES: Partial<Record<keyof Config, string>> = {
  endpoint: 'Base URL',
  api_key: 'API key',
  service_model: 'Background model',
  max_tokens: 'Longest answer',
  model_efforts: 'Reasoning effort by model',
  min_p: 'Min P',
  top_k: 'Top K',
  top_p: 'Top P',
  stop: 'Stop sequences',
  prompt_cache_keepalive_minutes: 'Prompt cache keepalive',
  reviewer_shadow: 'Reviewer dry run',
  bash_timeout: 'Shell command timeout',
  tool_call_activity_timeout: 'Idle agent timeout',
  tool_result_max_context_percent: 'Tool result limit',
  tool_result_min_tokens: 'Tool result minimum',
  temp_directory: 'Temporary folder',
  show_thinking_in_chat: 'Show thinking',
  show_system_prompt_in_chat: 'Show system prompts',
  show_tool_parameters_in_chat: 'Show tool parameters',
  enable_terminal_hyperlinks: 'Clickable links',
  enable_session_title_generation: 'Session titles',
  diff_display_enabled: 'Show diffs',
  diff_display_layout: 'Diff layout',
  diff_display_context_lines: 'Diff context',
  diff_display_theme: 'Diff theme',
  diff_display_max_file_size: 'Diff highlighting limit',
  diff_display_color_added: 'Color of added lines',
  diff_display_color_removed: 'Color of removed lines',
  diff_display_color_modified: 'Color of diff headings',
  search_api_key: 'Search API key',
};

/** What a setting is called wherever its key is not what someone types: `Base URL`. */
export const settingName = (key: keyof Config): string =>
  SETTING_NAMES[key] ?? key.replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());

const VALUE_NAMES: Partial<Record<keyof Config, Readonly<Record<string, string>>>> = {
  provider: Object.fromEntries(MODEL_PROVIDERS.map(({ value, label }) => [value, label])),
  permission_mode: PERMISSION_MODE_LABELS,
  reviewer_effort: { inherit: 'Same as the model' },
  // Any color can be typed here, so these are not among the choices.
  diff_display_color_removed: { auto: 'Auto' },
  diff_display_color_added: { auto: 'Auto' },
  diff_display_color_modified: { auto: 'Auto' },
  search_provider: Object.fromEntries(Object.entries(SEARCH_PROVIDER_INFO).map(([id, { displayName }]) => [id, displayName])),
};

function formatNumber(key: keyof Config, value: number): string {
  if (value === 0 && OFF_AT_ZERO.has(key)) return 'Off';
  const unit = CONFIG_UNITS[key];
  return unit === undefined ? String(value) : unit === 'percent' ? `${value}%` : unit === 'byte' ? fileSize(value) : plural(value, unit);
}

/** What a value is called on screen. What to type for it is in `CONFIG_CHOICES`. */
export function formatConfigValue(key: keyof Config, value: unknown): string {
  // Among the settings that can be undefined, only the hooks are not for the model.
  if (value === undefined && key !== 'hooks') return 'model default';
  if (value == null || value === '') return 'not set';
  if (SECRET_CONFIG_KEYS.has(key)) return 'set';
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (typeof value === 'number') return formatNumber(key, value);
  if (typeof value !== 'string') return JSON.stringify(value);
  const name = VALUE_NAMES[key]?.[value];
  if (name) return name;
  // Any other choice is a plain word. Efforts are written the way servers call them.
  return CONFIG_CHOICES[key] && !EFFORT_LEVELS.includes(value) ? value.replace(/^./, first => first.toUpperCase()) : value;
}
