/**
 * FreshnessLabel - status text whose brightness tracks how recently the model
 * produced output.
 *
 * A turn that has quietly died looks exactly like a turn that is working, until
 * the watchdog eventually gives up minutes later. Tying the label's brightness
 * to time-since-last-output makes that visible immediately: text stays solid
 * while output flows, dims as the silence grows, and breathes once the silence
 * is long enough to be worth doubting.
 *
 * Silence is read from a getter on the shared animation tick rather than passed
 * as a prop, so per-chunk updates never re-render the surrounding row.
 */

import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import { AnimationTicker } from '@services/AnimationTicker.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { ProgressIndicator, useMotionEnabled } from './ProgressIndicator.js';
import type { Motion } from '../theme/glyphs.js';

/** Output within this window reads as live; the label stays at full strength. */
const FRESH_MS = 4_000;
/** Past this, the silence is long enough to show as a dimmed label. */
const SLOWING_MS = 15_000;
/** Past this, the label breathes - something may well be wrong. */
const STALE_MS = 45_000;
/** Ticks per breath phase at the shared 5fps cadence (~1.6s in, ~1.6s out). */
const BREATH_FRAMES = 8;

export type FreshnessTone = 'fresh' | 'slowing' | 'stale-in' | 'stale-out';

/**
 * Exported for tests: the tone this silence and animation frame produce.
 *
 * `dimmed` floors the ramp one step below full strength, for the phase where the
 * request is out and nothing has come back: no output has been produced, so
 * rendering the label at full strength would overstate what is happening.
 */
export function freshnessTone(silenceMs: number | null, frame: number, dimmed = false): FreshnessTone {
  if (silenceMs === null || silenceMs < FRESH_MS) return dimmed ? 'slowing' : 'fresh';
  if (silenceMs < SLOWING_MS) return 'slowing';
  if (silenceMs < STALE_MS) return 'stale-in';
  return Math.floor(frame / BREATH_FRAMES) % 2 === 0 ? 'stale-in' : 'stale-out';
}

export interface FreshnessLabelProps {
  /** The status text itself. */
  text: string;
  /** Milliseconds since the last model output, or null when not applicable. */
  getSilenceMs?: () => number | null;
  kind: Motion;
  /** Hold the label at the dimmed level even when the silence is short. */
  dimmed?: boolean;
}

export const FreshnessLabel: React.FC<FreshnessLabelProps> = ({ kind, text, getSilenceMs, dimmed = false }) => {
  const theme = useTheme();
  const enabled = useMotionEnabled();
  const ticker = AnimationTicker.getInstance();
  // Seeded from the current silence rather than defaulting to 'fresh': the first
  // render happens before effects run, and a hardcoded default painted one
  // full-strength frame before the real tone took over.
  const [tone, setTone] = useState<FreshnessTone>(() =>
    freshnessTone(getSilenceMs?.() ?? null, ticker.getFrame(), dimmed)
  );

  useEffect(() => {
    if (!getSilenceMs) return undefined;
    const sample = () => {
      const next = freshnessTone(getSilenceMs(), enabled ? ticker.getFrame() : 0, dimmed);
      // Only a tone change re-renders; the tick itself is not a render trigger.
      setTone(prev => (prev === next ? prev : next));
    };
    sample();
    return ticker.subscribe(sample);
  }, [ticker, getSilenceMs, dimmed, enabled]);


  // The floor is applied here, not only where the tone is sampled: sampling runs
  // in an effect, one frame behind the render where `dimmed` flipped, and that
  // frame would show at full strength.
  const shown = dimmed && tone === 'fresh' ? 'slowing' : tone;

  // Attributes rather than a grey ramp, which collapses into one shade on
  // 16-color terminals. The breath swings between dim and dim italic.
  const stale = shown === 'stale-in' || shown === 'stale-out';
  const pace = stale ? 4 : shown === 'slowing' && !dimmed ? 2 : 1;
  return <>
    <ProgressIndicator kind={stale ? 'waiting' : kind} pace={pace}
      role={kind === 'stop' ? 'danger' : kind === 'attention' ? 'warning' : shown === 'fresh' ? 'accent' : 'muted'}/>
    <Text {...(kind === 'stop' ? theme.danger : shown !== 'fresh' && theme.muted)} italic={enabled && shown === 'stale-out'}> {text}</Text>
  </>;
};
