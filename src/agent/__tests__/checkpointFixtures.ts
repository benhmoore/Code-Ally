import type { SemanticCheckpointState } from '../compaction/types.js';

/** Model proposals contain evidence changes, never authoritative requests. */
export function proposalFromState(state: SemanticCheckpointState) {
  const { userConstraints, decisions, completedWork, durableFacts, artifacts,
    activeWork, blockers, nextActions, unresolvedQuestions } = state;
  return {
    additions: { userConstraints, decisions, completedWork, durableFacts, artifacts },
    frontier: { activeWork, blockers, nextActions, unresolvedQuestions },
  };
}
