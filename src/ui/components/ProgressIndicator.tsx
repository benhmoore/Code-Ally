/** The glyph for work in progress, moving at the shared animation cadence. */
import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { SPINNERS } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';

export function ProgressIndicator({ type = 'arc', role = 'accent' }: {
  type?: keyof typeof SPINNERS;
  role?: Role;
}) {
  const theme = useTheme();
  const frames = SPINNERS[type];
  const ticker = AnimationTicker.getInstance();
  const [frame, setFrame] = useState(() => ticker.getFrame());
  useEffect(() => ticker.subscribe(() => setFrame(ticker.getFrame())), [ticker]);
  return <Text {...theme[role]}>{frames[frame % frames.length]}</Text>;
}
