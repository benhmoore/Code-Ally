import type { Message } from '../../types/index.js';

export type CompactionTrigger = 'automatic' | 'manual' | 'recovery' | 'model-switch';
export type CompactionPhase = 'pre-turn' | 'mid-turn' | 'post-turn' | 'manual' | 'resume';
/**
 * `provider-native` checkpoints carry provider-owned compaction state.
 * `openai-native` is the pre-generalization spelling, still read from saved sessions.
 */
export type CompactionStrategy = 'local-structured' | 'local-extractive' | 'provider-native' | 'openai-native';
export type CheckpointPortability = 'model-validated' | 'extractive';

export interface SemanticFact {
  text: string;
  sourceMessageIds: string[];
}

export interface SemanticDecision extends SemanticFact {
  rationale?: string;
}

export interface SemanticBlocker extends SemanticFact {
  exactError?: string;
}

export interface ArtifactReference {
  path: string;
  reason: string;
  operation: 'read' | 'modified' | 'created' | 'referenced';
  sourceMessageIds: string[];
  contentHash?: string;
  symbol?: string;
  lineStart?: number;
  lineEnd?: number;
}

/** Portable, provider-neutral task state carried across context windows. */
export interface SemanticCheckpointStateV1 {
  schemaVersion: 1;
  objective: SemanticFact | null;
  currentRequest: SemanticFact | null;
  /** Exact user directions in chronological order. Absent in older v1 checkpoints. */
  userDirections?: SemanticFact[];
  userConstraints: SemanticFact[];
  decisions: SemanticDecision[];
  completedWork: SemanticFact[];
  activeWork: SemanticFact[];
  blockers: SemanticBlocker[];
  nextActions: SemanticFact[];
  unresolvedQuestions: SemanticFact[];
  durableFacts: SemanticFact[];
  artifacts: ArtifactReference[];
}

export interface CompactionBudgetMetrics {
  contextWindow: number;
  estimatedBefore: number;
  exactBefore?: number;
  triggerBudget: number;
  targetBudget: number;
  outputReserve: number;
  safetyReserve: number;
  after: number;
}

export type ProviderCheckpointState =
  | { kind: 'chat' }
  | {
      kind: 'openai-responses';
      provider?: 'openai-responses';
      model?: string;
      items: unknown[];
      coveredMessageIds: string[];
      pendingAssistant?: { content: string; toolCallIds: string[] };
    }
  | {
      kind: 'anthropic-messages';
      provider?: 'anthropic';
      model?: string;
      /**
       * Canonical Messages API history exactly as sent and received (JSON
       * `MessageParam`s, no `cache_control` markers). Replayed verbatim and only
       * ever appended to, so signed thinking blocks stay bound to an unchanged
       * prefix and the prompt cache keeps matching.
       */
      messages: unknown[];
      /** Last task context already present in the append-only stream. */
      lastDynamicContext?: string;
      coveredMessageIds: string[];
      pendingAssistant?: { content: string; toolCallIds: string[] };
      /** Beta features the replayed history depends on (e.g. signed compaction blocks). */
      betas?: string[];
    };

/**
 * A committed handoff between context windows. This is persisted independently
 * from wire messages so regenerated system prompts can never erase it.
 */
export interface ConversationCheckpointV1 {
  schemaVersion: 1;
  id: string;
  parentId?: string;
  generation: number;
  createdAt: string;
  trigger: CompactionTrigger;
  phase: CompactionPhase;
  strategy: CompactionStrategy;
  portability: CheckpointPortability;
  provider: string;
  model: string;
  source: {
    firstMessageId: string;
    lastMessageId: string;
    messageIds: string[];
    digest: string;
  };
  retainedMessageIds: string[];
  semanticState: SemanticCheckpointStateV1;
  providerState: ProviderCheckpointState;
  replacementMessages: Message[];
  budget: CompactionBudgetMetrics;
  focus?: string;
  degradedReason?: string;
}

export function emptySemanticCheckpoint(): SemanticCheckpointStateV1 {
  return {
    schemaVersion: 1,
    objective: null,
    currentRequest: null,
    userDirections: [],
    userConstraints: [],
    decisions: [],
    completedWork: [],
    activeWork: [],
    blockers: [],
    nextActions: [],
    unresolvedQuestions: [],
    durableFacts: [],
    artifacts: [],
  };
}
