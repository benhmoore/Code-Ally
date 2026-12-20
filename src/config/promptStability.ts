/**
 * One decision for everything a cached provider renders ahead of the
 * conversation: the tool schemas and the system prompt. Both are part of the
 * request prefix, so a byte changing in either re-bills what follows it.
 */
export type PromptStabilitySetting = 'auto' | 'stable' | 'adaptive';
export type PromptStabilityMode = 'stable' | 'adaptive';

/** `auto` follows the transport capability; local providers stay adaptive. */
export function resolvePromptStabilityMode(
  setting: PromptStabilitySetting | undefined,
  transportCachesPrefix: boolean | undefined,
): PromptStabilityMode {
  if (setting === 'stable' || setting === 'adaptive') return setting;
  return transportCachesPrefix ? 'stable' : 'adaptive';
}
