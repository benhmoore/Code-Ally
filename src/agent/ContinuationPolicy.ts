/** Shared ordering for decisions at a completed response boundary. */
export type ContinuationDecision =
  | 'terminal'
  | 'requirements'
  | 'tools'
  | 'objective'
  | 'unfinished_work'
  | 'complete';

export interface ContinuationInputs {
  terminal?: boolean;
  unmetRequirements?: boolean;
  hasToolCalls?: boolean;
  unreportedObjective?: boolean;
  unfinishedWork?: boolean;
}

export function decideContinuation(input: ContinuationInputs): ContinuationDecision {
  if (input.terminal) return 'terminal';
  if (input.hasToolCalls) return 'tools';
  if (input.unmetRequirements) return 'requirements';
  if (input.unreportedObjective) return 'objective';
  if (input.unfinishedWork) return 'unfinished_work';
  return 'complete';
}
