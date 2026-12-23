/** Decides once, at startup, whether the terminal gets colour. */
import type { ColorSupportLevel } from 'chalk';

export interface ColorSupport {
  color: boolean;
  /**
   * For chalk, which also draws bold, dim and inverse with it. A terminal without
   * colour keeps the lowest level so those still say what is selected or secondary.
   */
  level: ColorSupportLevel;
}

export function resolveColorSupport(env: NodeJS.ProcessEnv, detected: ColorSupportLevel, isTTY: boolean): ColorSupport {
  const forced = env.FORCE_COLOR;
  if (forced === '0' || forced === 'false') return withoutColor(isTTY && env.TERM !== 'dumb');
  if (forced !== undefined) return { color: true, level: Math.max(1, detected) as ColorSupportLevel };
  if (env.TERM === 'dumb') return withoutColor(false);
  if (env.NO_COLOR || detected === 0) return withoutColor(isTTY);
  return { color: true, level: detected };
}

const withoutColor = (attributes: boolean): ColorSupport => ({ color: false, level: attributes ? 1 : 0 });
