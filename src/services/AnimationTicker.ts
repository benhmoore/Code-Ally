/**
 * AnimationTicker - Single global heartbeat for all UI updates
 *
 * Fundamental Architecture:
 * - ONE interval for the entire application (no component-level timers)
 * - Provides the frame number of the current tick
 * - Prevents render thrashing by coordinating all updates to one tick
 *
 * Performance Benefits:
 * - N spinners + M timers = 1 render per tick (not N+M renders)
 * - Completed content never subscribes (zero re-renders)
 * - Predictable, coordinated update rhythm
 */

import { ANIMATION_TIMING } from '../config/constants.js';

type TickCallback = () => void;

export class AnimationTicker {
  private static instance: AnimationTicker | null = null;
  private subscribers: Set<TickCallback> = new Set();
  private frame: number = 0;
  private interval: NodeJS.Timeout | null = null;
  private readonly frameRate: number = ANIMATION_TIMING.FRAME_RATE;

  private constructor() {}

  static getInstance(): AnimationTicker {
    if (!AnimationTicker.instance) {
      AnimationTicker.instance = new AnimationTicker();
    }
    return AnimationTicker.instance;
  }

  /**
   * Subscribe to animation ticks
   * Returns unsubscribe function
   */
  subscribe(callback: TickCallback): () => void {
    this.subscribers.add(callback);

    // Start interval if this is the first subscriber
    if (this.subscribers.size === 1 && !this.interval) {
      this.start();
    }

    // Return unsubscribe function
    return () => {
      this.subscribers.delete(callback);

      // Stop interval if no more subscribers
      if (this.subscribers.size === 0 && this.interval) {
        this.stop();
      }
    };
  }

  /**
   * Get current frame number (for calculating spinner position)
   * Advances at ~12 fps for smooth animations synchronized with Ink rendering
   */
  getFrame(): number {
    // Frame advances on each tick (12 fps)
    return this.frame;
  }

  private start(): void {
    this.interval = setInterval(() => {
      this.frame++;
      // Notify all subscribers in sync - ONE coordinated update
      this.subscribers.forEach(callback => callback());
    }, this.frameRate);
  }

  private stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}
