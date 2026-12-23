/** How far a delegated agent goes: what the levels are called, and the time and output each allows. */

export const THOROUGHNESS_LEVELS = ['quick', 'medium', 'very thorough', 'uncapped'] as const;
export type ThoroughnessLevel = (typeof THOROUGHNESS_LEVELS)[number];

const LIMITS: Readonly<Record<ThoroughnessLevel, { minutes?: number; maxTokens?: number }>> = {
  quick: { minutes: 1, maxTokens: 3000 },
  medium: { minutes: 3, maxTokens: 6000 },
  'very thorough': { minutes: 6 },
  uncapped: {},
};

/** Minutes an agent may take, if there is a limit. */
export const getThoroughnessDuration = (level: ThoroughnessLevel): number | undefined => LIMITS[level].minutes;

/** Tokens a response may have: the setting, unless the level asks for something shorter. */
export const getThoroughnessMaxTokens = (level: ThoroughnessLevel, configured: number): number =>
  Math.min(configured, LIMITS[level].maxTokens ?? configured);
