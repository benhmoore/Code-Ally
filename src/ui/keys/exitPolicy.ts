/** What Ctrl+C does. One press does one thing, and a press that did something never counts towards exit. */
export type InterruptStep = 'back' | 'interrupt' | 'clear' | 'arm' | 'exit';

export interface InterruptState {
  /** An agent request is in front. It covers any open surface. */
  request: boolean;
  surface: boolean;
  /** The composer holds text. */
  draft: boolean;
  running: boolean;
  /** An interrupt was sent and the turn has not ended yet. */
  settling: boolean;
  /** The previous press armed exit. */
  armed: boolean;
}

export function nextInterruptStep(state: InterruptState): InterruptStep {
  // A turn that will not stop must not trap the user, so it is interrupted once.
  if (state.request && !state.settling) return 'interrupt';
  if (state.surface && !state.request) return 'back';
  if (state.draft && !state.request) return 'clear';
  if (state.running && !state.settling) return 'interrupt';
  return state.armed ? 'exit' : 'arm';
}
