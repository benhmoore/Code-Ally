/** The glyph for work in progress, moving at the shared animation cadence. */
import React, { useEffect, useState } from 'react';
import { Text, useIsScreenReaderEnabled } from 'ink';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { MOTION, type Motion } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';

export function useMotionEnabled() {
  const reader = useIsScreenReaderEnabled();
  return !reader && process.env.ALLY_REDUCED_MOTION !== '1' && process.env.TERM !== 'dumb';
}

export function toolMotion(name: string): Motion {
  switch (name) {
    case 'grep': case 'glob': case 'web-search': case 'lint': return 'scan';
    case 'read': case 'ls': case 'tree': return 'flow';
    case 'wait': case 'watch': case 'web-fetch': return 'waiting';
    default: return 'active';
  }
}

export function ProgressIndicator({ kind = 'active', role = 'accent', offset = 0, pace = 1 }: {
  kind?: Motion;
  offset?: number;
  pace?: number;
  role?: Role;
}) {
  const theme = useTheme();
  const enabled = useMotionEnabled();
  const frames = MOTION[kind];
  const once = kind === 'attention' || kind === 'stop';
  const ticker = AnimationTicker.getInstance();
  const at = React.useCallback((beat: number) => frames.charAt(once ? Math.min(beat, frames.length - 1) : (Math.floor(beat / pace) + offset) % frames.length), [frames, once, pace, offset]);
  const [glyph, setGlyph] = useState(() => at(once ? 0 : ticker.getFrame()));
  useEffect(() => {
    if (!enabled) return undefined;
    const start = once ? ticker.getFrame() : 0;
    const unsubscribe = ticker.subscribe(() => {
      const beat = ticker.getFrame() - start;
      setGlyph(at(beat));
      if (once && beat >= frames.length - 1) unsubscribe();
    });
    setGlyph(at(ticker.getFrame() - start));
    return unsubscribe;
  }, [ticker, enabled, frames, once, at]);
  const still = once ? frames.at(-1) : frames[0];
  return <Text {...theme[role]}>{enabled ? frames.includes(glyph) ? glyph : frames[0] : still}</Text>;
}
