import { MODEL_DEFAULT_EFFORT, REASONING_EFFORT_API_VALUES } from './constants.js';

/** Every level a user can store, lowest first. */
export const EFFORT_LEVELS: readonly string[] = REASONING_EFFORT_API_VALUES;

/** Levels the OpenAI-compatible chat and Ollama wire formats accept. */
const THREE_LEVELS = ['low', 'medium', 'high'];

export function isEffortLevel(value: unknown): value is string {
  return typeof value === 'string' && EFFORT_LEVELS.includes(value);
}

/**
 * Map a level onto the highest one a transport can send. Levels at or below the
 * ceiling pass through unchanged; unknown strings are left to the server.
 */
export function clampEffort(effort: string | undefined, ceiling: string): string | undefined {
  if (!effort) return effort;
  const from = EFFORT_LEVELS.indexOf(effort);
  const limit = EFFORT_LEVELS.indexOf(ceiling);
  return from > limit && limit >= 0 ? ceiling : effort;
}

/**
 * Levels worth offering for a model when discovery cannot say. Ollama is handled
 * separately because it depends on the model's thinking capability.
 */
export function defaultOfferedEfforts(transport: string): string[] {
  if (transport === 'openai-compat' || transport === 'openai-responses' || transport === 'anthropic')
    return [...THREE_LEVELS];
  return [];
}

/** Responses API models that take a `reasoning` block (o-series and GPT-5 and GPT-6 families). */
export const RESPONSES_REASONING_MODEL = /^(?:o\d|gpt-[56](?:\.|-|$))/i;

/** Split `/model effort` style input into a storable value, or undefined when invalid. */
export function parseEffortInput(input: string, offered?: readonly string[]): string | undefined {
  const value = input.trim().toLowerCase();
  if (value === MODEL_DEFAULT_EFFORT || value === 'model-default') return MODEL_DEFAULT_EFFORT;
  if (!isEffortLevel(value)) return undefined;
  return offered && !offered.includes(value) ? undefined : value;
}

export function effortLabel(value: string): string {
  return value === MODEL_DEFAULT_EFFORT ? 'Model default' : value;
}
