/** Durable audit of the automatic permission check, separate from human consent. */
export interface PermissionDecision {
  toolName: string;
  verdict: 'allow' | 'ask' | 'deny';
  reason: string;
  source: 'policy' | 'reviewer' | 'shadow' | 'chat-reviewer';
  timestamp: number;
  reviewerModel?: string;
  /** The exact shell operation is eligible for a second review while its prompt is visible. */
  reviewInPrompt?: boolean;
}
